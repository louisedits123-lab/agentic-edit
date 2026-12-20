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

// range: { from, to } in seconds renders just that part (the In to Out range); omit for the whole sequence.
// size: { width, height } renders at another frame size (same shape as the sequence, or it letterboxes).
export async function renderSequence({ quality = 'high', onProgress = () => {}, signal, range, size } = {}) {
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
  const sink = long ? partsSink() : null;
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

  const output = new MB.Output({
    format,
    target: long ? new MB.StreamTarget(sink.writable, { chunked: true, chunkSize: 8 * 1024 * 1024 }) : new MB.BufferTarget(),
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
    const mix = await mixAudio();
    cancelled();
    let audioSource = null;
    if (mix && aCodec) {
      audioSource = new MB.AudioBufferSource({ codec: aCodec, bitrate: 192000 });
      output.addAudioTrack(audioSource);
    } else if (mix && !aCodec) warn('noaudioenc', 'This browser cannot encode sound, so the file has no audio.');

    await output.start();

    // ----- picture -----
    const lanes = p.tracks.filter((t) => t.kind === 'video' && !t.hidden).reverse().map((tr) => ({
      i: 0, reader: null,
      clips: p.clips.filter((c) => c.trackId === tr.id)
        .map((c) => ({ c, f0: Math.round(c.start * fps), f1: Math.round((c.start + c.dur) * fps) }))
        .filter((x) => x.f1 > x.f0).sort((a, b) => a.f0 - b.f0),
    }));
    const totalSamples = Math.min(mix ? mix.length : 0, Math.round(duration * SAMPLE_RATE));
    let fed = 0;
    const feedAudio = async (untilSample) => {
      while (audioSource && fed < Math.min(untilSample, totalSamples)) {
        const n = Math.min(SAMPLE_RATE, totalSamples - fed);
        const chunk = new AudioBuffer({ length: n, numberOfChannels: 2, sampleRate: SAMPLE_RATE });
        for (let k = 0; k < 2; k++) chunk.copyToChannel(mix.getChannelData(k).subarray(fed, fed + n), k);
        await audioSource.add(chunk);
        fed += n;
      }
    };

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
    const blob = long ? sink.toBlob(mime) : new Blob([output.target.buffer], { type: mime });
    return { blob, ext, mime, warnings, frames: N, duration, videoCodec: vCodec, audioCodec: audioSource ? aCodec : null, width: W, height: H, fps };
  } catch (e) {
    try { await output.cancel(); } catch { /* already closed */ }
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

  async function mixAudio() {
    const clips = p.clips.filter((c) => {
      const tr = trackOf(c), m = mediaOf(c);
      return tr && tr.kind === 'audio' && audioTrackAudible(tr, p.tracks) && !c.mute && c.vol > 0 && !c.text && m && m.kind !== 'image';
    });
    if (!clips.length) return null;
    const off = new OfflineAudioContext(2, Math.ceil(duration * SAMPLE_RATE) + 1, SAMPLE_RATE);
    const whole = new Map();
    let any = false;
    for (const c of clips) {
      cancelled();
      const m = mediaOf(c);
      if (!ready(m)) { warn('off:' + c.mediaId, `“${m.name}” is offline, so its clips are silent in the export.`); continue; }
      let part = null;
      const info = await openInput(m.id);
      if (info.at && info.aOk) {
        try { part = await decodeRange(info.at, c.in, c.in + c.dur); } catch (e) { console.warn('Audio decode failed', m.name, e); }
      }
      if (!part) {
        if (!whole.has(m.id)) {
          whole.set(m.id, exportBlob(m.id).arrayBuffer().then((ab) => off.decodeAudioData(ab)).catch(() => null));
        }
        const buf = await whole.get(m.id);
        if (buf) part = { buffer: buf, offset: c.in };
      }
      if (!part) { warn('aud:' + m.id, `The sound of “${m.name}” could not be decoded, so it is silent in the export.`); continue; }
      const node = off.createBufferSource();
      node.buffer = part.buffer;
      const gain = off.createGain();
      gain.gain.value = c.vol;
      node.connect(gain).connect(off.destination);
      node.start(c.start, part.offset, c.dur);
      any = true;
      await pause();
    }
    return any ? off.startRendering() : null;
  }

  // Decodes [t0, t1) of an audio track into one buffer whose first sample is at t0.
  async function decodeRange(track, t0, t1) {
    const sink = new MB.AudioBufferSink(track);
    const chunks = [];
    let total = 0, sr = 0, ch = 1, firstTs = null;
    for await (const w of sink.buffers(t0, t1)) {
      if (firstTs === null) { firstTs = w.timestamp; sr = w.buffer.sampleRate; ch = Math.min(2, w.buffer.numberOfChannels); }
      chunks.push(w.buffer);
      total += w.buffer.length;
    }
    if (!chunks.length) return null;
    const lead = Math.round((firstTs - t0) * sr);
    const len = Math.max(1, total + lead);
    const out = new AudioBuffer({ length: len, numberOfChannels: ch, sampleRate: sr });
    let pos = lead;
    for (const b of chunks) {
      for (let k = 0; k < ch; k++) {
        const data = b.getChannelData(Math.min(k, b.numberOfChannels - 1));
        if (pos >= 0) { if (pos < len) out.copyToChannel(data, k, pos); }
        else if (pos + data.length > 0) out.copyToChannel(data.subarray(-pos), k, 0);
      }
      pos += b.length;
    }
    return { buffer: out, offset: 0 };
  }
}
