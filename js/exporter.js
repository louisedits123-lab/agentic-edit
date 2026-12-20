// Offline render of the timeline to a video file.
//
// Frames are decoded straight from the source files, composited on a canvas exactly as the monitor
// does, and encoded with the browser's hardware encoder. Sound is mixed with an offline audio graph.
// This runs as fast as the machine allows, not in real time, and never drops frames.

import { state } from './store.js';
import { rt, loadMB, exportBlob, exportUrl } from './media.js';
import { audioTrackAudible, FRAME_NUDGE } from './player.js';
import { drawLayer } from './compose.js';
import { fontsReady } from './text.js';

export class ExportCancelled extends Error {
  constructor() { super('Export cancelled'); this.name = 'ExportCancelled'; }
}

const SAMPLE_RATE = 48000;
// Sound is mixed this many seconds at a time as the picture renders, so memory stays flat however long
// the cut is. (Mixing a whole 15-minute timeline up front holds over a gigabyte.)
const SOUND_WINDOW = 30;
const AAC_URL = 'https://cdn.jsdelivr.net/npm/@mediabunny/aac-encoder@1.66.5/dist/bundles/mediabunny-aac-encoder.min.mjs';
// Hands the thread back between batches of work so the page stays responsive. A message is used, not a
// timer: timers run at most once a second in a background tab, which made an export crawl there, and
// even in front each one costs about 4 ms.
const breather = new MessageChannel();
const waiting = [];
breather.port1.onmessage = () => waiting.shift()();
const pause = () => new Promise((resolve) => { waiting.push(resolve); breather.port2.postMessage(0); });

// MP4 wants AAC sound. Chrome on Linux and Firefox have no AAC encoder of their own, so fetch one.
let aacTried = false;
async function ensureAac(MB, opts) {
  if (await MB.canEncodeAudio('aac', opts)) return true;
  if (!aacTried) {
    aacTried = true;
    try {
      new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); // throws where the page may not compile WebAssembly
      (await import(AAC_URL)).registerAacEncoder();
    } catch (e) { console.warn('AAC encoder add-on is not available here', e); }
  }
  return MB.canEncodeAudio('aac', opts).catch(() => false);
}

// Collects the file in pieces instead of one huge buffer, so long videos need far less memory.
// The muxer writes forward, then goes back once or twice to fill in sizes; those land in the stored pieces.
function partsSink() {
  const parts = [];
  let end = 0;
  const writable = new WritableStream({
    write({ data, position }) {
      if (position >= end) {
        if (position > end) parts.push({ pos: end, data: new Uint8Array(position - end) });
        parts.push({ pos: position, data: data.slice() });
        end = position + data.length;
        return;
      }
      const stop = position + data.length;
      for (const part of parts) {
        const a = Math.max(position, part.pos), b = Math.min(stop, part.pos + part.data.length);
        if (b > a) part.data.set(data.subarray(a - position, b - position), a - part.pos);
      }
      if (stop > end) { parts.push({ pos: end, data: data.slice(end - position) }); end = stop; }
    },
  });
  return { writable, toBlob: (type) => new Blob(parts.map((x) => x.data), { type }) };
}

// Writes the video straight into a file the person chose (a file handle from the browser's "save as"
// chooser), piece by piece as it is made, so a long video never piles up in memory.
async function diskSink(handle) {
  const stream = await handle.createWritable();
  let end = 0, open = true;
  const put = async (data, position) => {
    await stream.write({ type: 'write', position, data });
    end = Math.max(end, position + data.length);
  };
  return {
    put,
    writable: new WritableStream({ write: ({ data, position }) => put(data, position) }),
    size: () => end,
    async close() { if (open) { open = false; await stream.close(); } },
    // Throws the half-written video away. A file that was there before stays as it was; the empty one the
    // chooser made for a new name is removed.
    async discard() {
      if (!open) return;
      open = false;
      try { await stream.abort(); } catch { /* already closed */ }
      try { if (handle.remove && (await handle.getFile()).size === 0) await handle.remove(); } catch { /* leave it */ }
    },
  };
}

// range: { from, to } in seconds renders just that part (the In to Out range); omit for the whole sequence.
// size: { width, height } renders at another frame size (same shape as the sequence, or it letterboxes).
// file: a file handle to write the video into as it renders; without one the video comes back as a blob.
export async function renderSequence({ quality = 'high', onProgress = () => {}, signal, range, size, file, soundWindow = SOUND_WINDOW } = {}) {
  const MB = await loadMB();
  if (!MB) throw new Error('The video encoder could not be loaded. Check your connection and try again.');
  if (typeof VideoEncoder === 'undefined') throw new Error('This browser cannot encode video. Open the editor in a current version of Chrome or Edge.');

  const p = JSON.parse(JSON.stringify(state.project));
  const fps = p.seq.fps;
  const SW = p.seq.width, SH = p.seq.height;              // sequence space: where clips are laid out
  const W = (size ? size.width : SW) & ~1, H = (size ? size.height : SH) & ~1;   // output frame
  const fitS = Math.min(W / SW, H / SH);
  await fontsReady(p);
  p.clips = p.clips.filter((c) => c.enabled !== false);
  if (range && range.to > range.from) {
    // Cut the copy down to the range and slide it to start at zero.
    const { from, to } = range;
    p.clips = p.clips.filter((c) => c.start < to - 1e-6 && c.start + c.dur > from + 1e-6).map((c) => {
      const head = Math.max(0, from - c.start);
      const end = Math.min(c.start + c.dur, to);
      return { ...c, in: c.in + head, start: c.start + head - from, dur: end - (c.start + head), textOffset: head };
    });
  }
  const duration = p.clips.reduce((d, c) => Math.max(d, c.start + c.dur), 0);
  const N = Math.round(duration * fps);
  if (N < 1) throw new Error('The timeline is empty.');

  const warnings = [];
  const warned = new Set();
  const warn = (key, text) => { if (!warned.has(key)) { warned.add(key); warnings.push(text); } };
  const mediaOf = (c) => p.media.find((m) => m.id === c.mediaId);
  const trackOf = (c) => p.tracks.find((t) => t.id === c.trackId);
  const cancelled = () => { if (signal && signal.aborted) throw new ExportCancelled(); };

  // ----- pick a format this browser can write -----
  const bpp = { standard: 0.07, high: 0.12, max: 0.2 }[quality] || 0.12;
  const vBitrate = Math.round(Math.min(80e6, Math.max(1.5e6, W * H * fps * bpp)));
  const vOpts = { width: W, height: H, bitrate: vBitrate, frameRate: fps };
  const aOpts = { numberOfChannels: 2, sampleRate: SAMPLE_RATE, bitrate: 192000 };
  // Short videos are built in memory with the index up front. Longer ones are written in pieces.
  const long = duration > 150;
  const sink = long && !file ? partsSink() : null;
  let format, vCodec, aCodec, ext, mime;
  if (await MB.canEncodeVideo('avc', vOpts)) {
    format = new MB.Mp4OutputFormat({ fastStart: long ? false : 'in-memory' });
    vCodec = 'avc'; ext = 'mp4'; mime = 'video/mp4';
    aCodec = (await ensureAac(MB, aOpts)) ? 'aac' : await MB.getFirstEncodableAudioCodec(['opus'], aOpts);
  } else {
    vCodec = await MB.getFirstEncodableVideoCodec(['vp9', 'vp8', 'av1'], vOpts);
    format = new MB.WebMOutputFormat();
    ext = 'webm'; mime = 'video/webm';
    aCodec = await MB.getFirstEncodableAudioCodec(['opus', 'vorbis'], aOpts);
  }
  if (!vCodec) throw new Error('This browser has no video encoder for this frame size. Try Chrome or Edge, or a smaller frame size.');

  // ----- source files -----
  const inputs = new Map();
  const whole = new Map();    // files decoded whole for their sound, as a last resort
  const openInput = (id) => {
    if (!inputs.has(id)) {
      inputs.set(id, (async () => {
        const input = new MB.Input({ source: new MB.BlobSource(exportBlob(id)), formats: MB.ALL_FORMATS });
        const info = { input, vt: null, at: null, vOk: false, aOk: false, firstTs: 0 };
        try {
          info.vt = await input.getPrimaryVideoTrack();
          info.at = await input.getPrimaryAudioTrack();
          if (info.vt) { info.vOk = await info.vt.canDecode(); info.firstTs = await info.vt.getFirstTimestamp(); }
          if (info.at) info.aOk = await info.at.canDecode();
        } catch { /* unreadable container: fall back to media elements */ }
        return info;
      })());
    }
    return inputs.get(id);
  };
  const ready = (m) => m && rt.get(m.id) && rt.get(m.id).status === 'ready';

  const disk = file ? await diskSink(file) : null;
  const output = new MB.Output({
    format,
    target: long ? new MB.StreamTarget((disk || sink).writable, { chunked: true, chunkSize: 8 * 1024 * 1024 }) : new MB.BufferTarget(),
  });
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: false });
  const videoSource = new MB.CanvasSource(canvas, { codec: vCodec, bitrate: vBitrate, keyFrameInterval: 2 });
  output.addVideoTrack(videoSource, { frameRate: fps });

  const readers = new Set();
  try {
    // ----- sound -----
    onProgress({ phase: 'Mixing sound', done: 0, total: N });
    const heard = audibleClips();
    let audioSource = null;
    if (heard.length && aCodec) {
      audioSource = new MB.AudioBufferSource({ codec: aCodec, bitrate: 192000 });
      output.addAudioTrack(audioSource);
    } else if (heard.length && !aCodec) warn('noaudioenc', 'This browser cannot encode sound, so the file has no audio.');

    await output.start();

    // ----- picture -----
    const lanes = p.tracks.filter((t) => t.kind === 'video' && !t.hidden).reverse().map((tr) => ({
      i: 0, reader: null,
      clips: p.clips.filter((c) => c.trackId === tr.id)
        .map((c) => ({ c, f0: Math.round(c.start * fps), f1: Math.round((c.start + c.dur) * fps) }))
        .filter((x) => x.f1 > x.f0).sort((a, b) => a.f0 - b.f0),
    }));
    const totalSamples = audioSource ? Math.round(duration * SAMPLE_RATE) : 0;
    const WIN = Math.max(1, Math.round(soundWindow)) * SAMPLE_RATE;
    let fed = 0, winAt = -1, win = null;   // win: the mixed stretch that holds sample `fed` (null = silence)
    const feedAudio = async (untilSample) => {
      const stop = Math.min(untilSample, totalSamples);
      while (fed < stop) {
        const at = Math.floor(fed / WIN) * WIN;
        if (at !== winAt) { win = await mixSound(heard, at, Math.min(WIN, totalSamples - at)); winAt = at; cancelled(); }
        const n = Math.min(SAMPLE_RATE, at + WIN - fed, totalSamples - fed);
        const chunk = new AudioBuffer({ length: n, numberOfChannels: 2, sampleRate: SAMPLE_RATE });
        if (win) for (let k = 0; k < 2; k++) chunk.copyToChannel(win.getChannelData(k).subarray(fed - at, fed - at + n), k);
        await audioSource.add(chunk);
        fed += n;
      }
    };
    await feedAudio(1);   // mixes the first stretch, so "Mixing sound" is what is on screen meanwhile

    for (let f = 0; f < N; f++) {
      cancelled();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
      ctx.setTransform(fitS, 0, 0, fitS, (W - SW * fitS) / 2, (H - SH * fitS) / 2);
      for (const lane of lanes) {
        while (lane.i < lane.clips.length && lane.clips[lane.i].f1 <= f) {
          if (lane.reader) { lane.reader.close(); readers.delete(lane.reader); lane.reader = null; }
          lane.i++;
        }
        const cur = lane.clips[lane.i];
        if (!cur || cur.f0 > f) continue;
        if (!lane.reader) { lane.reader = await openReader(cur.c); readers.add(lane.reader); }
        const fr = await lane.reader.next(f);
        if (fr) drawLayer(ctx, cur.c, fr, SW, SH, f / fps - cur.c.start + (cur.c.textOffset || 0), fitS);
      }
      await videoSource.add(f / fps, 1 / fps);
      await feedAudio(Math.round(((f + 1) / fps + 0.5) * SAMPLE_RATE));
      if (f % 4 === 0) { onProgress({ phase: 'Rendering', done: f, total: N }); await pause(); }
    }
    await feedAudio(Infinity);
    onProgress({ phase: 'Finishing the file', done: N, total: N });
    await output.finalize();
    let blob = null;
    if (disk) {
      if (!long) await disk.put(new Uint8Array(output.target.buffer), 0);
      await disk.close();
    } else blob = long ? sink.toBlob(mime) : new Blob([output.target.buffer], { type: mime });
    return {
      blob, file: disk ? file : null, size: disk ? disk.size() : blob.size,
      ext, mime, warnings, frames: N, duration, videoCodec: vCodec, audioCodec: audioSource ? aCodec : null, width: W, height: H, fps,
    };
  } catch (e) {
    try { await output.cancel(); } catch { /* already closed */ }
    if (disk) await disk.discard();
    throw e;
  } finally {
    for (const r of readers) r.close();
    for (const pr of inputs.values()) pr.then((i) => i.input.dispose()).catch(() => {});
  }

  // ----- helpers -----
  async function openReader(clip) {
    const none = { next: async () => null, close() {} };
    if (clip.text) return { next: async () => ({ text: true }), close() {} };
    const m = mediaOf(clip);
    if (!ready(m)) { warn('off:' + clip.mediaId, `“${m ? m.name : 'A missing file'}” is offline, so its clips are black in the export.`); return none; }
    const r = rt.get(m.id);
    if (m.kind === 'image') {
      const frame = { src: r.img, w: r.img.width, h: r.img.height };
      return { next: async () => frame, close() {} };
    }
    if (m.kind !== 'video') return none;
    const info = await openInput(m.id);
    if (info.vt && info.vOk) {
      const f0 = Math.round(clip.start * fps), f1 = Math.round((clip.start + clip.dur) * fps);
      const stamps = (function* () {
        for (let f = f0; f < f1; f++) yield Math.max(info.firstTs, clip.in + (f / fps - clip.start) + FRAME_NUDGE);
      })();
      // Keep see-through areas of overlay clips (a keyed "subscribe" animation, for example).
      const alpha = await info.vt.canBeTransparent().catch(() => false);
      const frames = new MB.CanvasSink(info.vt, { poolSize: 2, alpha });
      const iter = frames.canvasesAtTimestamps(stamps);
      let last = null;
      return {
        async next() {
          const { value, done } = await iter.next();
          if (!done && value) last = { src: value.canvas, w: value.canvas.width, h: value.canvas.height };
          return last;
        },
        close() { if (iter.return) iter.return().catch(() => {}); },
      };
    }
    // The decoder API cannot read this file; seek a media element frame by frame instead (slower).
    const el = document.createElement('video');
    el.muted = true; el.preload = 'auto'; el.playsInline = true;
    el.src = exportUrl(m.id);
    const loaded = new Promise((res) => {
      el.addEventListener('loadeddata', res, { once: true });
      el.addEventListener('error', res, { once: true });
      setTimeout(res, 10000);
    });
    return {
      async next(f) {
        await loaded;
        if (!el.videoWidth) { warn('dec:' + m.id, `“${m.name}” could not be decoded, so its clips are black in the export.`); return null; }
        const t = clip.in + (f / fps - clip.start) + FRAME_NUDGE;
        if (Math.abs(el.currentTime - t) > 1e-4) {
          const seeked = new Promise((res) => { el.addEventListener('seeked', res, { once: true }); setTimeout(res, 4000); });
          el.currentTime = t;
          await seeked;
        }
        return { src: el, w: el.videoWidth, h: el.videoHeight };
      },
      close() { el.removeAttribute('src'); el.load(); },
    };
  }

  // Clips that will be heard, in the files that are here.
  function audibleClips() {
    return p.clips.filter((c) => {
      const tr = trackOf(c), m = mediaOf(c);
      if (!(tr && tr.kind === 'audio' && audioTrackAudible(tr, p.tracks) && !c.mute && c.vol > 0 && !c.text && m && m.kind !== 'image')) return false;
      if (!ready(m)) { warn('off:' + c.mediaId, `“${m.name}” is offline, so its clips are silent in the export.`); return false; }
      return true;
    });
  }

  // Mixes samples [s0, s0 + n) of the sequence. Null means silence.
  async function mixSound(clips, s0, n) {
    const t0 = s0 / SAMPLE_RATE, t1 = (s0 + n) / SAMPLE_RATE;
    const off = new OfflineAudioContext(2, n, SAMPLE_RATE);
    let any = false;
    for (const c of clips) {
      const a = Math.max(c.start, t0), b = Math.min(c.start + c.dur, t1);
      const len = b - a;
      if (len < 1 / SAMPLE_RATE) continue;
      cancelled();
      const m = mediaOf(c);
      const from = c.in + (a - c.start);   // where this stretch starts in the file
      let part = null;
      const info = await openInput(m.id);
      if (info.at && info.aOk) {
        try { part = await decodeRange(info.at, from, from + len); } catch (e) { console.warn('Audio decode failed', m.name, e); }
      }
      if (!part) {
        const buf = await wholeSound(m);
        if (buf) part = { buffer: buf, at: 0 };
      }
      if (!part) { warn('aud:' + m.id, `The sound of “${m.name}” could not be decoded, so it is silent in the export.`); continue; }
      const node = off.createBufferSource();
      node.buffer = part.buffer;
      const gain = off.createGain();
      gain.gain.value = c.vol;
      node.connect(gain).connect(off.destination);
      // The buffer's first sample sits at file time part.at: usually just before `from`, so play from
      // inside it. Passing the exact offset keeps one stretch's end in step with the next one's start.
      const lead = part.at - from;
      if (lead > 0) { if (len - lead > 0) node.start(a - t0 + lead, 0, len - lead); }
      else node.start(a - t0, -lead, len);
      any = true;
      await pause();
    }
    return any ? off.startRendering() : null;
  }

  // Last resort for a file whose sound the decoder API cannot read: decode all of it with the browser's
  // audio decoder. Only for files small enough to hold in memory.
  function wholeSound(m) {
    if (!whole.has(m.id)) {
      const blob = exportBlob(m.id);
      whole.set(m.id, blob.size > 400e6 ? Promise.resolve(null)
        : blob.arrayBuffer().then((ab) => new OfflineAudioContext(2, 1, SAMPLE_RATE).decodeAudioData(ab)).catch(() => null));
    }
    return whole.get(m.id);
  }

  // Decodes the part of an audio track that covers [t0, t1). `at` is the file time of the first sample.
  async function decodeRange(track, t0, t1) {
    const sink = new MB.AudioBufferSink(track);
    const chunks = [];
    let total = 0, sr = 0, ch = 1, at = null;
    for await (const w of sink.buffers(t0, t1)) {
      if (at === null) { at = w.timestamp; sr = w.buffer.sampleRate; ch = Math.min(2, w.buffer.numberOfChannels); }
      chunks.push(w.buffer);
      total += w.buffer.length;
    }
    if (!chunks.length) return null;
    const out = new AudioBuffer({ length: total, numberOfChannels: ch, sampleRate: sr });
    let pos = 0;
    for (const b of chunks) {
      for (let k = 0; k < ch; k++) out.copyToChannel(b.getChannelData(Math.min(k, b.numberOfChannels - 1)), k, pos);
      pos += b.length;
    }
    return { buffer: out, at };
  }
}
