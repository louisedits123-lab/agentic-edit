// Media files: import, probing, thumbnails, waveform peaks and a local cache.
//
// Project JSON only describes media. The files themselves live here, in memory, keyed by media id:
//   rt.get(id) = { status: 'loading'|'ready'|'missing'|'error', blob, url, thumb, peaks, peaksRate, img, note, full }
// For media published as a small preview copy (media.proxy), blob/url are that copy and `full` is
// { blob, url } once the person has imported the original. Playback uses the copy (light, smooth) unless
// state.proxies is off; export always uses the original when it is there.

import { state, emit, uid, mediaById } from './store.js';

export const rt = new Map();
export const PEAK_RATE = 100; // waveform peaks per second

const MB_URL = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.5/dist/bundles/mediabunny.min.mjs';
let mbPromise = null;
// Mediabunny reads and writes media files. Resolves to null if it cannot be loaded.
export function loadMB() {
  return (mbPromise ||= import(MB_URL)
    .catch(() => import('../vendor/mediabunny.min.mjs')) // the same build, shipped with the page, for when the CDN is unreachable
    .catch((e) => { console.warn('Mediabunny did not load', e); return null; }));
}

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|ogv)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
export function kindOf(file) {
  const t = file.type || '';
  if (t.startsWith('video/') || VIDEO_EXT.test(file.name)) return 'video';
  if (t.startsWith('audio/') || AUDIO_EXT.test(file.name)) return 'audio';
  if (t.startsWith('image/') || IMAGE_EXT.test(file.name)) return 'image';
  return null;
}

// Files up to this size are remembered in this browser between visits.
export const KEEP_MAX = 512 * 1048576;

// ---------- import ----------
// Adds files to the project's media, or reconnects them to offline media with the same file name.
// Returns { added: [media], relinked: number, skipped: [names], big: number of files too large to remember }.
export async function importFiles(files) {
  const added = [];
  const skipped = [];
  let relinked = 0;
  let big = 0;
  // Files under a Windows short name go last: by then the files with full names have taken their places,
  // which usually leaves one place the short name can mean.
  const ordered = [...files].sort((a, b) => (shortName(a.name) ? 1 : 0) - (shortName(b.name) ? 1 : 0));
  for (const file of ordered) {
    const same = (m) => namesOf(m).some((n) => n.toLowerCase() === file.name.toLowerCase());
    // What the file is: by its type or extension, by what the project expects under that name, or, for a
    // file with neither (a download with no extension, a Windows short name), by its first bytes.
    const kind = kindOf(file) || state.project.media.find(same)?.kind || await sniffKind(file);
    if (!kind) { skipped.push(file.name); continue; }
    if (file.size > KEEP_MAX) big++;
    // A file of this name that is still loading (a preview copy arriving with the page) decides what this
    // file is for: its original, or something new. Wait for it rather than import a double.
    await settled((m) => same(m) || isOwnCopy(m, file));
    // A preview copy published with the page is swapped for the original when it is imported.
    const proxy = state.project.media.find((m) => m.proxy && same(m) && !rt.get(m.id)?.full && rt.get(m.id)?.status === 'ready');
    if (proxy) {
      if (await attachOriginal(proxy, file)) relinked++; else skipped.push(file.name);
      continue;
    }
    const offline = slotFor(file, kind);
    if (offline) {
      // The page's own preview copy, added by hand, keeps the project's numbers (the cut was built against the original).
      if (await attach(offline, file, !isOwnCopy(offline, file), isOriginalFor(offline, file), true)) relinked++;
      else { skipped.push(file.name); rt.set(offline.id, { status: 'missing', note: 'Offline' }); } // still waiting for a file that opens
      continue;
    }
    const m = { id: uid(), name: file.name, kind, duration: 0, width: 0, height: 0, hasAudio: kind !== 'image', size: file.size };
    const ok = await attach(m, file, true);
    if (!ok) { skipped.push(file.name); rt.delete(m.id); continue; }
    state.project.media.push(m);
    added.push(m);
  }
  emit('media');
  return { added, relinked, skipped, big };
}

// A project made elsewhere can name a small preview copy for a file (media.src). When that copy is not in
// this page and a file is added by hand, the file is the original unless it is that very preview copy.
const isOwnCopy = (m, file) => !!m.src && m.src.split('/').pop().toLowerCase() === String(file.name || '').toLowerCase();
const isOriginalFor = (m, file) => !!m.proxy && !isOwnCopy(m, file);

// Which offline item a file is for, or null if it is a new file. Tried in turn, each needing a single
// answer: the same name (or the name of the copy published with the page); the same name once spaces,
// underscores and punctuation are set aside ("TCW Intro (with sound).mp4" for "TCW_Intro_with_sound.mp4");
// the same size in bytes as the project recorded (the very same file under any name); and a Windows short
// name, which is what a file with a very long name arrives as ("PERSON~2.JPE").
function slotFor(file, kind) {
  const waiting = (m) => rt.get(m.id)?.status !== 'ready' && rt.get(m.id)?.status !== 'loading';
  const pool = state.project.media.filter(waiting);
  const lower = String(file.name).toLowerCase();
  const exact = pool.find((m) => namesOf(m).some((n) => n.toLowerCase() === lower) || isOwnCopy(m, file));
  if (exact) return exact;
  const only = (list) => (list.length === 1 ? list[0] : null);
  const alike = pool.filter((m) => m.kind === kind);
  const key = looseName(file.name);
  const short = shortName(file.name);
  return (key && only(alike.filter((m) => namesOf(m).some((n) => looseName(n) === key))))
    || (file.size > 0 && only(alike.filter((m) => m.size === file.size)))
    || (short && only(alike.filter((m) => namesOf(m).some((n) => fitsShortName(n, short)))))
    || null;
}

// Windows gives a file whose name or path is too long a short name: up to six letters of the name, "~",
// a number, and three letters of the extension. { base, ext } for such a name, else null.
function shortName(name) {
  const m = /^([^~.\s]{1,6})~\d{1,3}(?:\.([^.\s]{1,3}))?$/.exec(String(name || '').trim());
  return m ? { base: plain(m[1]), ext: plain(m[2] || '') } : null;
}
// Letters and digits only, capitals, accents dropped: how the two spellings are compared.
const plain = (text) => String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
function fitsShortName(longName, short) {
  const dot = longName.lastIndexOf('.');
  const stem = plain(dot > 0 ? longName.slice(0, dot) : longName);
  // The short extension is the start of whatever follows the last dot of the long name, which for a long
  // caption with a full stop in it is not a real extension at all.
  const ext = plain(dot > 0 ? longName.slice(dot + 1) : '');
  if (!ext.startsWith(short.ext) || !short.base) return false;
  // After a few files with the same six letters, Windows keeps two letters and adds a code.
  return stem.startsWith(short.base) || (short.base.length === 6 && stem.startsWith(short.base.slice(0, 2)) && /^[0-9A-F]{4}$/.test(short.base.slice(2)));
}

// The kind of a file from its first bytes, for files whose name and type say nothing.
async function sniffKind(file) {
  try {
    const b = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const at = (i, text) => [...text].every((ch, k) => b[i + k] === ch.charCodeAt(0));
    if ((b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) || (b[0] === 0x89 && at(1, 'PNG')) || at(0, 'GIF8') || (at(0, 'RIFF') && at(8, 'WEBP'))) return 'image';
    if (at(4, 'ftyp') || (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)) return 'video';
    if (at(0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) || (at(0, 'RIFF') && at(8, 'WAVE')) || at(0, 'OggS') || at(0, 'fLaC')) return 'audio';
  } catch { /* unreadable */ }
  return null;
}

// A replacement of another shape keeps the frame the cut was built with: the item's clips are cut to the
// shape of the file they were placed with, unless they already have one.
function keepFrame(m, w, h) {
  if (!(m.width > 0 && m.height > 0 && w > 0 && h > 0)) return;
  const was = m.width / m.height;
  if (Math.abs(was / (w / h) - 1) < 0.01) return;
  for (const c of state.project.clips) if (c.mediaId === m.id && !c.aspect) c.aspect = Math.round(was * 10000) / 10000;
}

// The names a media item answers to: its own, and any others the project lists for it (media.aka).
const namesOf = (m) => [m.name, ...(m.aka || [])];
// A file name with only its letters and digits, for telling that two spellings mean the same file.
const looseName = (name) => String(name || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// Resolves once no media entry that matches is still loading (or after a minute).
async function settled(match) {
  for (let i = 0; i < 600; i++) {
    if (!state.project.media.some((m) => match(m) && rt.get(m.id)?.status === 'loading')) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Connects a blob to a media entry: probes it, makes a thumbnail, starts the waveform.
// `original` marks a file added by hand as the full-quality original of a preview-copy entry.
async function attach(m, blob, fillMeta, original = false, byHand = fillMeta) {
  const prev = rt.get(m.id);
  const r = { status: 'loading', blob, url: URL.createObjectURL(blob), thumb: null, peaks: null, peaksRate: PEAK_RATE, img: null, note: '', full: null };
  rt.set(m.id, r);
  emit('media');
  try {
    if (m.kind === 'image') {
      r.img = await createImageBitmap(blob);
      if (fillMeta) keepFrame(m, r.img.width, r.img.height);
      if (fillMeta || !m.width) { m.width = r.img.width; m.height = r.img.height; }
      r.thumb = thumbFrom(r.img, r.img.width, r.img.height);
      r.status = 'ready';
    } else {
      const info = await probe(m, r);
      if (!info) { r.status = 'error'; r.note = 'This browser cannot read this file'; URL.revokeObjectURL(r.url); return false; }
      if (fillMeta && info.hasVideo) keepFrame(m, info.width, info.height);
      if (fillMeta || !m.duration) {
        m.duration = info.duration;
        m.width = info.width; m.height = info.height;
        m.hasAudio = info.hasAudio;
        if (info.fps > 0) m.fps = Math.round(info.fps * 1000) / 1000;
        if (m.kind === 'video' && !info.hasVideo) m.kind = 'audio';
      }
      r.thumb = info.thumb;
      r.status = info.playable ? 'ready' : 'error';
      if (!info.playable) r.note = 'This browser cannot play this file’s video format';
      if (m.hasAudio && !(m.peaks && await loadPeaksFile(m, r))) queuePeaks(m);
    }
  } catch (e) {
    console.warn('Import failed', m.name, e);
    r.status = 'error'; r.note = 'This file could not be opened';
    return false;
  }
  if (original) r.full = { blob, url: r.url };
  // Files added by hand are remembered in this browser; files published with the page are fetched each time.
  r.kept = !m.src || byHand;
  r.original = original;
  if (r.kept) cachePut(m.id, { id: m.id, blob, thumb: r.thumb, peaks: r.peaks, original });
  if (prev && prev.url && prev !== r) setTimeout(() => URL.revokeObjectURL(prev.url), 5000);
  emit('media');
  return true;
}

// Keeps the original file next to its preview copy. It must be playable here, or the copy stays in charge.
export async function attachOriginal(m, blob) {
  const r = rt.get(m.id);
  const full = { blob, url: URL.createObjectURL(blob) };
  if (m.kind !== 'image') {
    const el = await elementProbe(full.url, false);
    if (!el.ok || (m.kind === 'video' && !el.width)) { URL.revokeObjectURL(full.url); return false; }
  }
  r.full = full;
  cachePut(m.id + '#full', { id: m.id + '#full', blob });
  emit('media');
  return true;
}

async function probe(m, r) {
  const out = { duration: 0, width: 0, height: 0, hasAudio: false, hasVideo: false, thumb: null, playable: true, fps: 0 };
  let parsed = false;
  const MB = await loadMB();
  if (MB) {
    try {
      const input = new MB.Input({ source: new MB.BlobSource(r.blob), formats: MB.ALL_FORMATS });
      const vt = await input.getPrimaryVideoTrack();
      const at = await input.getPrimaryAudioTrack();
      out.duration = await input.computeDuration();
      out.hasVideo = !!vt; out.hasAudio = !!at;
      if (vt) { out.width = await vt.getDisplayWidth(); out.height = await vt.getDisplayHeight(); }
      // The frame rate, from the first packets: a new sequence takes it from the first clip.
      if (vt) { try { out.fps = (await vt.computePacketStats(50)).averagePacketRate || 0; } catch { /* not known */ } }
      parsed = out.duration > 0 && (out.hasVideo || out.hasAudio);
      input.dispose();
    } catch (e) { /* fall through to the media element */ }
  }
  const el = await elementProbe(r.url, m.kind === 'video');
  if (!parsed) {
    if (!el.ok) return null;
    out.duration = el.duration;
    out.hasVideo = el.width > 0;
    out.hasAudio = true; // a media element cannot tell; assume sound is there
    out.width = el.width; out.height = el.height;
  } else {
    out.playable = el.ok && (!out.hasVideo || el.width > 0);
    if (el.width) { out.width = el.width; out.height = el.height; }
  }
  out.thumb = el.thumb;
  return out.duration > 0 ? out : null;
}

function once(target, events, ms) {
  return new Promise((resolve) => {
    const done = (e) => { clearTimeout(t); for (const n of events) target.removeEventListener(n, done); resolve(e ? e.type : 'timeout'); };
    const t = setTimeout(done, ms);
    for (const n of events) target.addEventListener(n, done);
  });
}

async function elementProbe(url, wantThumb) {
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.playsInline = true;
  v.src = url;
  const res = { ok: false, duration: 0, width: 0, height: 0, thumb: null };
  try {
    const first = await once(v, ['loadedmetadata', 'error'], 10000);
    if (first !== 'loadedmetadata') return res;
    res.ok = true;
    res.duration = Number.isFinite(v.duration) ? v.duration : 0;
    res.width = v.videoWidth; res.height = v.videoHeight;
    if (wantThumb && v.videoWidth) {
      v.currentTime = (res.duration || 0) * 0.33; // a third of the way in: past any lead-in, on the subject
      const s = await once(v, ['seeked', 'error'], 5000);
      if (s === 'seeked') {
        if (v.readyState < 2) await once(v, ['loadeddata', 'canplay'], 2000);
        res.thumb = thumbFrom(v, v.videoWidth, v.videoHeight);
      }
    }
  } finally {
    v.removeAttribute('src'); v.load();
  }
  return res;
}

function thumbFrom(source, w, h) {
  try {
    const c = document.createElement('canvas');
    c.height = 96; c.width = Math.max(1, Math.round((w / h) * 96));
    c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.62);
  } catch { return null; }
}

// ---------- waveform peaks ----------
// A file published with the page can come with its waveform already worked out (media.peaks = path to a
// JSON file { rate: 100, u16: base64 of 16-bit peaks }), which saves decoding all of its sound on load.
async function loadPeaksFile(m, r) {
  try {
    if (!ownFile(m.peaks)) return false;
    const res = await fetch(m.peaks);
    if (!res.ok) return false;
    const data = await res.json();
    if (data.rate !== PEAK_RATE || typeof data.u16 !== 'string') return false;
    const bin = atob(data.u16);
    const peaks = new Float32Array(bin.length >> 1);
    for (let i = 0; i < peaks.length; i++) peaks[i] = (bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)) / 65535;
    r.peaks = peaks;
    emit('peaks', m.id);
    return true;
  } catch { return false; }
}

let peakChain = Promise.resolve();
function queuePeaks(m) {
  peakChain = peakChain.then(() => computePeaks(m)).catch((e) => console.warn('Waveform failed', m.name, e));
}

async function computePeaks(m) {
  const r = rt.get(m.id);
  if (!r || r.peaks || !r.blob) return;
  const peaks = new Float32Array(Math.ceil(m.duration * PEAK_RATE) + 2);
  const put = (data, sr, t0) => {
    for (let i = 0; i < data.length; i += 3) {
      const idx = Math.floor((t0 + i / sr) * PEAK_RATE);
      if (idx < 0 || idx >= peaks.length) continue;
      const v = Math.abs(data[i]);
      if (v > peaks[idx]) peaks[idx] = v;
    }
  };
  let done = false;
  const MB = await loadMB();
  if (MB) {
    try {
      const input = new MB.Input({ source: new MB.BlobSource(r.blob), formats: MB.ALL_FORMATS });
      const at = await input.getPrimaryAudioTrack();
      if (at && await at.canDecode()) {
        r.peaks = peaks;
        const sink = new MB.AudioBufferSink(at);
        let last = performance.now();
        for await (const { buffer, timestamp } of sink.buffers()) {
          if (rt.get(m.id) !== r) break; // media was removed
          put(buffer.getChannelData(0), buffer.sampleRate, timestamp);
          if (performance.now() - last > 400) { last = performance.now(); emit('peaks', m.id); await new Promise((f) => setTimeout(f)); }
        }
        done = true;
      }
      input.dispose();
    } catch (e) { done = false; }
  }
  if (!done && r.blob.size < 250e6) {
    try {
      const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const ctx = new AC(1, 1, 44100);
      const buf = await ctx.decodeAudioData(await r.blob.arrayBuffer());
      peaks.fill(0);
      put(buf.getChannelData(0), buf.sampleRate, 0);
      done = true;
    } catch (e) { /* no waveform */ }
  }
  if (done) {
    r.peaks = peaks;
    if (r.kept) cachePut(m.id, { id: m.id, blob: r.blob, thumb: r.thumb, peaks, original: !!r.original });
  } else {
    r.peaks = null;
  }
  emit('peaks', m.id);
}

// ---------- restore on load ----------
// Brings media back for a loaded project: from this browser's cache, or from files published with the page.
export async function restoreMedia() {
  const mine = epoch; // another project may be opened while this one is still loading
  const jobs = state.project.media.map(async (m) => {
    if (rt.get(m.id)?.status === 'ready') return;
    // Files published with the page are always fetched fresh.
    if (m.src && ownFile(m.src)) {
      rt.set(m.id, { status: 'loading', note: '' });
      emit('media');
      try {
        const res = await fetch(m.src);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        if (mine !== epoch) return;
        await attachBundled(m, blob);
        // An original imported earlier for this preview copy comes back from the local cache.
        const orig = m.proxy ? await cacheGet(m.id + '#full') : null;
        const r = rt.get(m.id);
        if (orig?.blob && r?.status === 'ready' && mine === epoch) { r.full = { blob: orig.blob, url: URL.createObjectURL(orig.blob) }; emit('media'); }
        return;
      } catch (e) { console.warn('Could not load', m.src, e); }
    }
    // Imported files, and files added by hand where the page's own copy is not there, come from the local cache.
    const rec = await cacheGet(m.id);
    if (mine !== epoch) return;
    if (rt.get(m.id)?.blob) return;   // a file was added by hand while the cache was being read: that one wins
    if (rec?.blob) {
      const r = { status: 'ready', blob: rec.blob, url: URL.createObjectURL(rec.blob), thumb: rec.thumb || null, peaks: rec.peaks || null, peaksRate: PEAK_RATE, img: null, note: '', full: null };
      if (m.kind === 'image') {
        try { r.img = await createImageBitmap(rec.blob); } catch { r.status = 'error'; }
      }
      if (mine !== epoch) { URL.revokeObjectURL(r.url); return; }
      r.kept = true;
      r.original = !!(m.proxy && rec.original);
      if (r.original) r.full = { blob: r.blob, url: r.url };
      rt.set(m.id, r);
      if (m.kind !== 'image' && m.hasAudio && !r.peaks && !(m.peaks && await loadPeaksFile(m, r))) queuePeaks(m);
      emit('media');
      return;
    }
    if (mine !== epoch) return;
    rt.set(m.id, { status: 'missing', note: 'Offline' });
    emit('media');
  });
  await Promise.all(jobs);
  emit('media');
}

// Media published with the page lives beside it. A project file must not make the page fetch from anywhere else.
// A copy of the editor opened straight from disk has no files beside it to fetch.
function ownFile(src) {
  try {
    const base = new URL(document.baseURI);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') return false;
    return new URL(src, base).origin === base.origin;
  } catch { return false; }
}

async function attachBundled(m, blob) {
  // Keep the project's own numbers (the cut was built against them); only fill what is missing.
  const ok = await attach(m, blob, false);
  if (!ok) rt.set(m.id, { status: 'error', note: 'This file could not be opened' });
}

// Connects a chosen file to an offline media entry, even if its name differs.
export async function relinkTo(m, file) {
  const kind = kindOf(file) || m.kind;   // a file with no extension is taken for the kind it stands in for
  if (!kind || (kind === 'audio') !== (m.kind === 'audio')) return false;
  const was = m.kind;
  if (m.kind !== 'audio') m.kind = kind;
  const ok = await attach(m, file, true, isOriginalFor(m, file));
  if (ok) { m.name = file.name; m.size = file.size; }
  else { m.kind = was; rt.set(m.id, { status: 'missing', note: 'Offline' }); }
  emit('media');
  return ok;
}

export function removeMedia(id) {
  const r = rt.get(id);
  if (r?.url) URL.revokeObjectURL(r.url);
  if (r?.full) URL.revokeObjectURL(r.full.url);
  rt.delete(id);
  cacheDelete(id);
  cacheDelete(id + '#full');
}

// Lets go of every file, when another project replaces the open one. Otherwise the old files stay in
// memory, and a new project that reuses a media id would show the old file.
let epoch = 0;
export function dropAllRuntime() {
  epoch++;
  emit('dropmedia');   // players, the thumbnail grabber and the Source monitor let go of their files first
  for (const r of rt.values()) { if (r.url) URL.revokeObjectURL(r.url); if (r.full) URL.revokeObjectURL(r.full.url); }
  rt.clear();
  emit('media');
}

export const mediaReady = (id) => rt.get(id)?.status === 'ready';
// True while a media item is still the small preview copy rather than the original file.
export const isPreviewCopy = (m) => !!m.proxy && !rt.get(m.id)?.full;
// What the monitors play: the preview copy while "use preview copies" is on, else the original.
export function playUrl(id) {
  const r = rt.get(id);
  if (!r) return null;
  return r.full && !state.proxies ? r.full.url : r.url;
}
// What the exporter reads: always the best file there is.
export const exportBlob = (id) => { const r = rt.get(id); return r ? (r.full ? r.full.blob : r.blob) : null; };
export const exportUrl = (id) => { const r = rt.get(id); return r ? (r.full ? r.full.url : r.url) : null; };
export const mediaLabel = (id) => mediaById(id)?.name || 'Missing media';

// ---------- local cache (IndexedDB, this browser only) ----------
let dbPromise = null;
function db() {
  return (dbPromise ||= new Promise((resolve) => {
    try {
      const req = indexedDB.open('cutroom-media', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('media', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  }));
}
async function tx(mode, fn) {
  const d = await db();
  if (!d) return null;
  return new Promise((resolve) => {
    try {
      const t = d.transaction('media', mode);
      const req = fn(t.objectStore('media'));
      t.oncomplete = () => resolve(req?.result ?? null);
      t.onerror = t.onabort = () => resolve(null);
    } catch { resolve(null); }
  });
}
// Camera originals run to gigabytes; a browser takes minutes to copy one into its storage, or refuses.
// Those stay linked only while the page is open and are added again after a reload.
const cachePut = (id, rec) => (rec.blob && rec.blob.size > KEEP_MAX ? null : tx('readwrite', (s) => s.put(rec)));
const cacheGet = (id) => tx('readonly', (s) => s.get(id));
const cacheDelete = (id) => tx('readwrite', (s) => s.delete(id));
// Forgets cached files that the current project no longer uses.
export async function pruneCache() {
  const keys = await tx('readonly', (s) => s.getAllKeys());
  if (!keys) return;
  const keep = new Set(state.project.media.flatMap((m) => [m.id, m.id + '#full']));
  for (const k of keys) if (!keep.has(k)) cacheDelete(k);
}
