// Program playback engine.
//
// Every clip (or linked picture+sound pair) under or near the playhead gets a hidden <video> element.
// A clock drives the playhead; each element is nudged to stay on that clock, and the visible video
// tracks are composited onto the monitor canvas, bottom track first. Text clips are drawn directly.

import { state, on, emit, EPS, q, fps, clipEnd, mediaById, trackById, seqDuration } from './store.js';
import { rt, playUrl } from './media.js';
import { drawLayer } from './compose.js';

const PREROLL = 1.5;              // seconds ahead of a cut that the next clip is loaded and parked
export const FRAME_NUDGE = 0.002; // seek just inside the wanted frame, never on its edge

let canvas, ctx, stage;
let dirty = true;
let clock0 = 0, play0 = 0;
let rate = 1;                     // playback speed; negative plays backwards (picture only)
let range = null;                 // { from, to, loop } while playing a marked range
let viewZoom = 'fit';             // 'fit' or a factor (1 = one screen pixel per sequence pixel)
let audioCtx = null, master = null, analysers = null, audioFailed = false;
const meterBuf = new Float32Array(1024);

const shells = new Map();         // group key -> { el, node, gain, key, mediaId, src, pending, grace, failed, vol }
const idle = [];
let groups = [];
let groupsRev = -1;
let groupOfClip = new Map();

export function initPlayer(canvasEl, stageEl) {
  canvas = canvasEl; stage = stageEl;
  ctx = canvas.getContext('2d', { alpha: false });
  new ResizeObserver(fitCanvas).observe(stage);
  on('project', () => { fitCanvas(); dirty = true; });
  on('live', () => { dirty = true; });
  on('selection', () => { dirty = true; });
  on('media', () => { groupsRev = -1; dirty = true; });
  // Another project is replacing this one: every element lets go of its file before the files are freed.
  on('dropmedia', () => {
    for (const sh of [...shells.values()]) release(sh);
    for (const sh of idle) if (sh.src) { sh.el.removeAttribute('src'); sh.el.load(); sh.src = null; }
    groups = []; groupOfClip = new Map(); groupsRev = -1;
  });
  // A hidden tab gets no animation frames, so nothing would stop a clip at its cut or start the next one.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden || !state.playing) return;
    pause();
    sync(state.playhead); // stop the media elements now: the next frame may be minutes away
  });
  requestAnimationFrame(tick);
}

// ---------- monitor size ----------
function fitCanvas() {
  if (!state.project || !stage) return;
  const { width: W, height: H } = state.project.seq;
  const cs = getComputedStyle(stage);
  const aw = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const ah = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  if (aw <= 0 || ah <= 0) return;
  const s = viewZoom === 'fit' ? Math.min(aw / W, ah / H) : viewZoom;
  const cw = Math.max(1, Math.floor(W * s)), ch = Math.max(1, Math.floor(H * s));
  canvas.style.width = cw + 'px'; canvas.style.height = ch + 'px';
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pw = Math.min(W, Math.round(cw * dpr)), ph = Math.min(H, Math.round(ch * dpr));
  if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
  dirty = true;
  emit('view');
}
// 'fit', or a factor such as 0.5 or 1.
export function setViewZoom(z) { viewZoom = z === 'fit' ? 'fit' : Math.min(4, Math.max(0.1, Number(z) || 1)); fitCanvas(); }
export const getViewZoom = () => viewZoom;
// Screen pixels per sequence pixel right now.
export const viewScale = () => (canvas && state.project ? parseFloat(canvas.style.width) / state.project.seq.width : 1);
export const requestDraw = () => { dirty = true; };

// ---------- transport ----------
export function play() {
  const end = seqDuration();
  if (end <= 0) return;
  if (state.playing && rate === 1) return;
  if (!state.playing && state.playhead >= end - 0.5 / fps()) state.playhead = 0;
  ensureAudio();
  rate = 1;
  range = null;
  state.playing = true;
  clock0 = performance.now(); play0 = state.playhead;
  emit('playstate');
}
export function pause() {
  if (!state.playing) return;
  state.playing = false;
  rate = 1;
  range = null;
  state.playhead = q(state.playhead);
  dirty = true;
  emit('playstate');
  emit('playhead');
}
export const togglePlay = () => (state.playing ? pause() : play());
export function seek(t) {
  state.playhead = Math.max(0, state.playing ? t : q(t));
  if (state.playing) {
    clock0 = performance.now(); play0 = state.playhead;
    for (const sh of shells.values()) sh.grace = 0; // jump the playing clips to the new place now, not after their settling time
  }
  dirty = true;
  emit('playhead');
}
// J / L shuttle: each press in the same direction doubles the speed (up to 8x); the other direction
// turns around at normal speed. Backwards shows picture only.
export function shuttle(dir) {
  const end = seqDuration();
  if (end <= 0) return;
  let next = dir > 0 ? (state.playing && rate > 0 ? Math.min(8, rate * 2) : 1) : (state.playing && rate < 0 ? Math.max(-8, rate * 2) : -1);
  if (!state.playing && dir > 0 && state.playhead >= end - 0.5 / fps()) state.playhead = 0;
  ensureAudio();
  rate = next;
  range = null;
  state.playing = true;
  clock0 = performance.now(); play0 = state.playhead;
  emit('playstate');
}
export const playRate = () => (state.playing ? rate : 0);
// Plays from `from` to `to`, then stops there (or starts over when loop is set).
export function playRange(from, to, loop = false) {
  if (!(to > from)) return;
  ensureAudio();
  rate = 1;
  range = { from, to, loop };
  state.playing = true;
  state.playhead = from;
  clock0 = performance.now(); play0 = from;
  emit('playstate'); emit('playhead');
}

function tick(now) {
  if (state.project) {
    if (state.playing) {
      const end = range ? range.to : seqDuration();
      const t = play0 + ((now - clock0) / 1000) * rate;
      if (rate > 0 && t >= end) {
        if (range && range.loop) { state.playhead = range.from; clock0 = now; play0 = range.from; emit('playhead'); }
        else { state.playhead = end; pause(); }
      } else if (rate < 0 && t <= 0) { state.playhead = 0; pause(); }
      else { state.playhead = t; emit('playhead'); }
    }
    sync(state.playhead);
    if (state.playing || dirty) { dirty = false; draw(state.playhead); }
  }
  requestAnimationFrame(tick);
}

// ---------- audio graph ----------
function ensureAudio() {
  if (!audioCtx && !audioFailed) {
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      master = audioCtx.createGain();
      master.connect(audioCtx.destination);
      const split = audioCtx.createChannelSplitter(2);
      master.connect(split);
      analysers = [0, 1].map((ch) => {
        const a = audioCtx.createAnalyser();
        a.fftSize = 1024;
        split.connect(a, ch);
        return a;
      });
      for (const sh of [...shells.values(), ...idle]) wire(sh);
    } catch { audioFailed = true; audioCtx = null; }
  }
  if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  for (const sh of [...shells.values(), ...idle]) if (sh.gain) sh.el.muted = false;
}
function wire(sh) {
  if (!audioCtx || sh.node) return;
  try {
    sh.node = audioCtx.createMediaElementSource(sh.el);
    sh.gain = audioCtx.createGain();
    sh.gain.gain.value = 0;
    sh.node.connect(sh.gain).connect(master);
    sh.el.muted = false; sh.el.volume = 1;
    sh.vol = 0;
  } catch { sh.node = null; sh.gain = null; }
}
function setGain(sh, v) {
  if (sh.vol === v) return;
  sh.vol = v;
  if (sh.gain) sh.gain.gain.setTargetAtTime(v, audioCtx.currentTime, 0.006);
  else { sh.el.muted = v <= 0; sh.el.volume = Math.min(1, v); }
}
// Peak level of the left and right output right now, 0..1 (can exceed 1 when clipping). For the meters.
export function getLevels() {
  if (!analysers || !state.playing) return [0, 0];
  return analysers.map((a) => {
    a.getFloatTimeDomainData(meterBuf);
    let peak = 0;
    for (let i = 0; i < meterBuf.length; i++) { const v = Math.abs(meterBuf[i]); if (v > peak) peak = v; }
    return peak;
  });
}

export function audioTrackAudible(tr, tracks = state.project.tracks) {
  if (!tr || tr.muted) return false;
  const anySolo = tracks.some((t) => t.kind === 'audio' && t.solo);
  return !anySolo || tr.solo;
}

// ---------- player groups ----------
// A linked picture and sound clip that are still in sync share one element, so lips stay matched.
function rebuildGroups() {
  if (groupsRev === state.rev) return;
  groupsRev = state.rev;
  groups = [];
  groupOfClip = new Map();
  const byLink = new Map();
  const kind = (c) => trackById(c.trackId)?.kind;
  const single = (c) => ({
    key: 'c:' + c.id, mediaId: c.mediaId, offset: c.start - c.in,
    v: kind(c) === 'video' ? c : null, a: kind(c) === 'audio' ? c : null, start: c.start, end: clipEnd(c),
  });
  for (const c of state.project.clips) {
    if (c.enabled === false || !c.mediaId) continue;
    const m = mediaById(c.mediaId);
    if (!m || m.kind === 'image' || rt.get(m.id)?.status !== 'ready') continue;
    if (c.linkId) {
      if (!byLink.has(c.linkId)) byLink.set(c.linkId, []);
      byLink.get(c.linkId).push(c);
    } else groups.push(single(c));
  }
  for (const [linkId, list] of byLink) {
    const v = list.filter((c) => kind(c) === 'video');
    const a = list.filter((c) => kind(c) === 'audio');
    const paired = v.length === 1 && a.length === 1 && v[0].mediaId === a[0].mediaId
      && Math.abs((v[0].start - v[0].in) - (a[0].start - a[0].in)) < 1e-3
      && v[0].start <= clipEnd(a[0]) + EPS && a[0].start <= clipEnd(v[0]) + EPS;
    if (paired) {
      groups.push({
        key: 'l:' + linkId, mediaId: v[0].mediaId, offset: v[0].start - v[0].in, v: v[0], a: a[0],
        start: Math.min(v[0].start, a[0].start), end: Math.max(clipEnd(v[0]), clipEnd(a[0])),
      });
    } else for (const c of list) groups.push(single(c));
  }
  for (const g of groups) {
    if (g.v) groupOfClip.set(g.v.id, g);
    if (g.a) groupOfClip.set(g.a.id, g);
  }
}

function acquire(g) {
  const url = playUrl(g.mediaId);
  const i = idle.findIndex((s) => s.src === url);
  let sh = i >= 0 ? idle.splice(i, 1)[0] : idle.pop();
  if (!sh) {
    const el = document.createElement('video');
    el.playsInline = true; el.preload = 'auto'; el.muted = true;
    sh = { el, node: null, gain: null, key: null, mediaId: null, src: null, pending: null, grace: 0, failed: false, vol: -1 };
    const shell = sh;
    el.addEventListener('seeked', () => {
      dirty = true;
      if (shell.pending != null && Math.abs(el.currentTime - shell.pending) > 0.4 / fps()) el.currentTime = shell.pending;
      shell.pending = null;
    });
    el.addEventListener('loadeddata', () => { dirty = true; });
    el.addEventListener('error', () => { shell.failed = true; dirty = true; });
    wire(sh);
  }
  sh.key = g.key; sh.mediaId = g.mediaId; sh.pending = null; sh.grace = 0; sh.failed = false;
  if (sh.src !== url) { sh.el.src = url; sh.src = url; }
  shells.set(g.key, sh);
  return sh;
}
function release(sh) {
  shells.delete(sh.key);
  sh.key = null;
  if (!sh.el.paused) sh.el.pause();
  setGain(sh, 0);
  // Keep a few parked elements with their media loaded: the next jump cut from the same file reuses one.
  if (idle.filter((s) => s.src).length >= 4) { sh.el.removeAttribute('src'); sh.el.load(); sh.src = null; }
  idle.push(sh);
}

function sync(t) {
  rebuildGroups();
  const forward = state.playing && rate > 0;
  const need = new Set();
  const now = performance.now();
  for (const g of groups) {
    const active = t >= g.start - EPS && t < g.end - EPS;
    const soon = forward && !active && g.start > t && g.start - t < PREROLL * rate;
    if (!active && !soon) continue;
    need.add(g.key);
    let sh = shells.get(g.key);
    if (sh && (sh.mediaId !== g.mediaId || sh.src !== playUrl(g.mediaId))) { release(sh); sh = null; } // footage was replaced
    if (!sh) sh = acquire(g);
    const mt = (active ? t : g.start) - g.offset;
    const el = sh.el;
    // A clip can ask for more than its file holds (a shorter file was relinked): hold the last frame, in silence.
    const last = Number.isFinite(el.duration) ? Math.max(0, el.duration - 0.001) : Infinity;
    const run = active && forward && mt < last;

    // Sound: only at normal or double speed, forwards.
    let vol = 0;
    if (run && rate <= 2 && g.a && !g.a.mute && t >= g.a.start - EPS && t < clipEnd(g.a) && audioTrackAudible(trackById(g.a.trackId))) vol = g.a.vol;
    setGain(sh, vol);

    if (run) {
      if (el.paused) {
        if (Math.abs(el.currentTime - mt) > 0.04) el.currentTime = mt;
        el.playbackRate = rate;
        sh.grace = now + 700;
        el.play().catch((err) => {
          // Sound blocked until the page is clicked: keep the picture moving, unmute on the next Play.
          if (err && err.name === 'NotAllowedError') { el.muted = true; el.play().catch(() => {}); }
        });
      } else if (!el.seeking) {
        const drift = el.currentTime - mt;
        const ad = Math.abs(drift);
        if (ad > 0.35 * rate && now > sh.grace) { el.currentTime = mt + 0.05 * rate; sh.grace = now + 900; el.playbackRate = rate; }
        else if (ad > 0.04 * rate) el.playbackRate = rate * (drift > 0 ? 0.94 : 1.06);
        else if (ad < 0.012 * rate && el.playbackRate !== rate) el.playbackRate = rate;
      }
    } else {
      if (!el.paused) el.pause();
      if (el.playbackRate !== 1) el.playbackRate = 1;
      const target = Math.min(mt + FRAME_NUDGE, last);
      if (el.seeking) sh.pending = target;
      else if (Math.abs(el.currentTime - target) > 0.4 / fps()) { el.currentTime = target; sh.pending = null; }
    }
  }
  for (const [key, sh] of shells) if (!need.has(key)) release(sh);
}

// ---------- compositing ----------
// The picture layers at time t, bottom first: { c, src, w, h } for media, { c } for text, { c, offline } for
// missing media. Returns null when a needed frame has not decoded yet.
function layersAt(t) {
  const tracks = state.project.tracks;
  const layers = [];
  for (let i = tracks.length - 1; i >= 0; i--) {
    const tr = tracks[i];
    if (tr.kind !== 'video' || tr.hidden) continue;
    const c = state.project.clips.find((k) => k.trackId === tr.id && k.enabled !== false && t >= k.start - EPS && t < clipEnd(k) - EPS);
    if (!c) continue;
    if (c.text) { layers.push({ c }); continue; }
    const m = mediaById(c.mediaId);
    const r = rt.get(c.mediaId);
    if (!m || !r || r.status !== 'ready') { layers.push({ c, offline: m ? m.name : 'Missing media' }); continue; }
    if (m.kind === 'image') { layers.push({ c, src: r.img, w: r.img.width, h: r.img.height }); continue; }
    const sh = shells.get(groupOfClip.get(c.id)?.key);
    if (!sh || sh.failed) { layers.push({ c, offline: m.name }); continue; }
    if (sh.el.readyState >= 1 && !sh.el.videoWidth) continue;   // the file has sound only: no picture to wait for
    if (sh.el.readyState < 2) return null;
    layers.push({ c, src: sh.el, w: sh.el.videoWidth, h: sh.el.videoHeight });
  }
  return layers;
}

function draw(t) {
  const { width: W, height: H } = state.project.seq;
  const layers = layersAt(t);
  if (!layers) { dirty = true; return; } // frame not decoded yet: keep the last picture
  ctx.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  // An offline clip only shows its notice when nothing else is on screen; it never hides the layers below.
  const live = layers.filter((L) => !L.offline);
  if (!live.length && layers.length) drawOffline(ctx, W, H, layers[0].offline);
  const px = canvas.width / W;
  for (const L of live) {
    const local = t - L.c.start;
    // A selected title that has not typed itself out yet (typewriter reveal) shows faintly in full while
    // paused, so it can be seen and placed. Monitor only: playback and export show the real reveal.
    if (L.c.text && !state.playing && state.sel.has(L.c.id) && L.c.text.typewriter > local) {
      drawLayer(ctx, { ...L.c, opacity: (L.c.opacity ?? 1) * 0.5 }, L, W, H, L.c.text.typewriter, px);
    }
    drawLayer(ctx, L.c, L, W, H, local, px);
  }
  emit('frame');
}

// Draws the frame at the playhead into another canvas at full sequence size (for "Export frame").
// Returns false if a needed picture has not decoded yet.
export function renderFrameTo(target) {
  const { width: W, height: H } = state.project.seq;
  const layers = layersAt(state.playhead);
  if (!layers) return false;
  target.width = W; target.height = H;
  const g = target.getContext('2d', { alpha: false });
  g.fillStyle = '#000';
  g.fillRect(0, 0, W, H);
  for (const L of layers) if (!L.offline) drawLayer(g, L.c, L, W, H, state.playhead - L.c.start);
  return true;
}

export function drawOffline(g, W, H, name) {
  g.fillStyle = '#2a1512';
  g.fillRect(0, 0, W, H);
  g.fillStyle = '#ff8a66';
  g.textAlign = 'center';
  g.font = `600 ${Math.round(W / 18)}px system-ui, Arial, sans-serif`;
  g.fillText('Media offline', W / 2, H / 2 - W / 40);
  g.font = `400 ${Math.round(W / 30)}px system-ui, Arial, sans-serif`;
  g.fillText(String(name).slice(0, 48), W / 2, H / 2 + W / 24);
}
