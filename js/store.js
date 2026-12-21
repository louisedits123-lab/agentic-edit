// Project state, change events, undo history and autosave.
//
// A project is plain JSON:
//   { cutroom: 1, id, rev, name,
//     seq:    { width, height, fps },
//     media:  [{ id, name, kind: 'video'|'audio'|'image', duration, width, height, hasAudio, size, src?, proxy? }],
//     tracks: [{ id, kind: 'video'|'audio', name, hidden, muted, solo, locked }],   // top to bottom
//     clips:  [{ id, mediaId, trackId, start, in, dur, linkId, vol, mute, fit, scale, x, y, key,
//                rot, opacity, enabled, label, name, text }],
//     markers: [{ id, t, name, color }],
//     marks:   { in, out } }          // sequence In and Out points, or null
// A text clip has mediaId null and text: { content, font, size, color, align, lineHeight, tracking,
// stroke: { color, width } | null, shadow, box: { color, pad } | null, typewriter } (typewriter = seconds
// the letters take to appear, 0 for none). It sits on a video track like any other clip.
// Times are seconds, kept on frame boundaries. A clip on a video track is the picture of its media;
// a clip on an audio track is the sound. A video file with sound becomes two clips that share a linkId.

export const EPS = 1e-4;
const MAX_TIME = 86400; // one day: longer times in a file are mistakes, and would make an endless timeline
const SAVE_KEY = 'cutroom.project.v1';

const listeners = {};
export function on(evt, fn) { (listeners[evt] ||= []).push(fn); }
export function emit(evt, arg) { for (const fn of listeners[evt] || []) fn(arg); }

export const state = {
  project: null,
  sel: new Set(),      // selected clip ids
  gapSel: null,        // { trackId, start, end }
  binSel: null,        // selected media id
  playhead: 0,
  playing: false,
  tool: 'select',      // 'select' | 'razor'
  snap: true,
  linked: true,
  pps: 60,             // timeline zoom, pixels per second
  rev: 0,              // bumps on every project change
  targets: { v: 'V1', a: 'A1' },   // tracks that receive insert, overwrite and paste
  proxies: true,       // preview with the small preview copies where a file has both
  focus: 'timeline',   // active panel: 'timeline' | 'program' | 'source' | 'project' | 'effects'
  workspace: 'editing', // panel layout: 'editing' (monitors side by side) | 'vertical' (tall Program monitor)
  source: { mediaId: null, in: null, out: null, time: 0 },   // what the Source monitor shows
};

export const uid = () => Math.random().toString(36).slice(2, 10);

export function defaultTracks() {
  const v = (n) => ({ id: 'V' + n, kind: 'video', name: 'V' + n, hidden: false, muted: false, solo: false, locked: false });
  const a = (n) => ({ id: 'A' + n, kind: 'audio', name: 'A' + n, hidden: false, muted: false, solo: false, locked: false });
  return [v(3), v(2), v(1), a(1), a(2), a(3)];
}

export function newProject(name = 'Untitled cut') {
  return {
    cutroom: 1, id: uid(), rev: 1, name,
    seq: { width: 1080, height: 1920, fps: 30 },
    media: [], tracks: defaultTracks(), clips: [], markers: [], marks: { in: null, out: null },
  };
}

// Accepts a saved project, or the shorter hand-written form:
//   clips: [{ media: 'hook', track: 'V1', start: 0, in: 1.2, dur: 3, audio: 'A1' }]
// where `audio` adds the linked sound clip on that audio track.
// A file may hold anything: entries that are not objects are skipped, a repeated id keeps its first
// owner, times are kept within a day, and clips stacked on one track are trimmed so they follow each other.
export function normalizeProject(raw) {
  if (!raw || typeof raw !== 'object') raw = {};
  const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  const firstOf = (items) => { const seen = new Set(); return items.filter((x) => !seen.has(x.id) && seen.add(x.id)); };
  const p = newProject(typeof raw.name === 'string' ? raw.name : 'Untitled cut');
  if (raw.id) p.id = String(raw.id);
  if (Number.isFinite(raw.rev)) p.rev = raw.rev;
  const s = raw.seq || raw.sequence || {};
  p.seq = {
    width: clampInt(s.width, 16, 4096, 1080),
    height: clampInt(s.height, 16, 4096, 1920),
    fps: [24, 25, 30, 50, 60].includes(s.fps) ? s.fps : 30,
  };
  const tracks = firstOf(list(raw.tracks).map((t) => ({
    id: String(t.id), kind: t.kind === 'audio' ? 'audio' : 'video', name: String(t.name || t.id),
    hidden: !!t.hidden, muted: !!t.muted, solo: !!t.solo, locked: !!t.locked,
  })));
  if (tracks.length) p.tracks = tracks;
  p.media = firstOf(list(raw.media).map((m) => ({
    id: String(m.id || uid()), name: String(m.name || m.src || 'media'),
    kind: ['video', 'audio', 'image'].includes(m.kind) ? m.kind : 'video',
    duration: num(m.duration, 0), width: num(m.width, 0), height: num(m.height, 0),
    hasAudio: m.hasAudio !== false && m.kind !== 'image', size: num(m.size, 0),
    ...(m.src ? { src: String(m.src) } : {}),
    ...(m.proxy ? { proxy: true } : {}), // a small preview copy; the original relinks by file name
    ...(typeof m.peaks === 'string' ? { peaks: m.peaks } : {}),   // path to a precomputed waveform
    ...(m.fps > 0 && m.fps < 1000 ? { fps: +m.fps } : {}),        // the file's own frame rate, when it was read
    ...(Array.isArray(m.aka) ? { aka: m.aka.filter((n) => typeof n === 'string' && n).slice(0, 8) } : {}),   // other names the file goes by
    ...(typeof m.label === 'string' ? { label: m.label } : {}),   // colour chip in the Project panel
  })));
  const mediaIds = new Set(p.media.map((m) => m.id));
  const trackIds = new Set(p.tracks.map((t) => t.id));
  const clipIds = new Set();
  const f = p.seq.fps;
  const grid = (t) => Math.round(t * f) / f;
  const snap = (t) => grid(clamp(num(t, 0), -MAX_TIME, MAX_TIME));
  for (const c of list(raw.clips)) {
    const text = normalizeText(c.text);
    const mediaId = text ? null : String(c.mediaId ?? c.media ?? '');
    const trackId = String(c.trackId ?? c.track ?? '');
    if ((!text && !mediaIds.has(mediaId)) || !trackIds.has(trackId)) continue;
    const inT = snap(c.in);
    const dur = snap(c.dur ?? (num(c.out, 0) - num(c.in, 0)));
    if (!(dur > 0)) continue;
    const id = c.id && !clipIds.has(String(c.id)) ? String(c.id) : uid();
    clipIds.add(id);
    const clip = {
      id, mediaId, trackId, start: Math.max(0, snap(c.start)), in: Math.max(0, inT), dur,
      linkId: c.linkId ? String(c.linkId) : null,
      vol: clamp(num(c.vol, 1), 0, 2), mute: !!c.mute,
      fit: c.fit === 'fill' ? 'fill' : 'fit', scale: clamp(num(c.scale, 1), 0.1, 5), x: num(c.x, 0), y: num(c.y, 0),
      key: /^#[0-9a-f]{6}$/i.test(c.key || '') ? c.key.toLowerCase() : null, // colour made see-through, or null
      rot: num(c.rot, 0), opacity: clamp(num(c.opacity, 1), 0, 1), enabled: c.enabled !== false,
      aspect: c.aspect > 0 ? clamp(num(c.aspect, 1), 0.05, 20) : null,   // shape the picture is cut to (width / height), or null
      label: typeof c.label === 'string' ? c.label : null, name: typeof c.name === 'string' ? c.name : null,
      text,
    };
    p.clips.push(clip);
    if (c.audio && trackIds.has(String(c.audio))) {
      clip.linkId = clip.linkId || uid();
      p.clips.push({ ...clip, id: uid(), trackId: String(c.audio) });
    }
  }
  for (const t of p.tracks) {
    let prevEnd = 0;
    for (const c of p.clips.filter((k) => k.trackId === t.id).sort((a, b) => a.start - b.start)) {
      const end = c.start + c.dur;
      if (c.start < prevEnd - EPS) { c.in = grid(c.in + (prevEnd - c.start)); c.start = prevEnd; c.dur = grid(end - prevEnd); }
      if (c.dur > 0) prevEnd = grid(c.start + c.dur);
    }
  }
  p.clips = p.clips.filter((c) => c.dur > 0);
  const linked = new Map();
  for (const c of p.clips) if (c.linkId) linked.set(c.linkId, (linked.get(c.linkId) || 0) + 1);
  for (const c of p.clips) if (c.linkId && linked.get(c.linkId) < 2) c.linkId = null; // a link needs two clips
  p.markers = list(raw.markers).filter((m) => Number.isFinite(+m.t)).map((m) => ({
    id: String(m.id || uid()), t: Math.max(0, snap(m.t)), name: String(m.name || ''), color: typeof m.color === 'string' ? m.color : 'green',
  }));
  const mk = raw.marks && typeof raw.marks === 'object' ? raw.marks : {};
  p.marks = { in: Number.isFinite(mk.in) && mk.in !== null ? snap(mk.in) : null, out: Number.isFinite(mk.out) && mk.out !== null ? snap(mk.out) : null };
  return p;
}
export const TEXT_DEFAULTS = {
  content: 'Text', font: 'Cormorant Garamond', size: 60, color: '#ffffff', align: 'center', lineHeight: 1.15, tracking: 0,
  stroke: null, shadow: false, box: null, typewriter: 0,
};
function normalizeText(t) {
  if (!t || typeof t !== 'object') return null;
  const hex = (v, d) => (/^#[0-9a-f]{6}$/i.test(v || '') ? v.toLowerCase() : d);
  return {
    content: String(t.content ?? TEXT_DEFAULTS.content), font: String(t.font || TEXT_DEFAULTS.font),
    size: clamp(num(t.size, 60), 4, 600), color: hex(t.color, '#ffffff'),
    align: ['left', 'center', 'right'].includes(t.align) ? t.align : 'center',
    lineHeight: clamp(num(t.lineHeight, 1.15), 0.5, 4), tracking: clamp(num(t.tracking, 0), -50, 400),
    stroke: t.stroke && typeof t.stroke === 'object' ? { color: hex(t.stroke.color, '#000000'), width: clamp(num(t.stroke.width, 2), 0, 60) } : null,
    shadow: !!t.shadow,
    box: t.box && typeof t.box === 'object' ? { color: hex(t.box.color, '#000000'), pad: clamp(num(t.box.pad, 12), 0, 200) } : null,
    typewriter: clamp(num(t.typewriter, 0), 0, 30),
  };
}
const num = (v, d) => (Number.isFinite(+v) ? +v : d);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const clampInt = (v, a, b, d) => clamp(Math.round(num(v, d)), a, b);

// ---------- helpers ----------
export const fps = () => state.project.seq.fps;
export const frame = () => 1 / fps();
export const q = (t) => Math.round(t * fps()) / fps();
export const clipEnd = (c) => c.start + c.dur;
export const clipById = (id) => state.project.clips.find((c) => c.id === id);
export const trackById = (id) => state.project.tracks.find((t) => t.id === id);
export const mediaById = (id) => state.project.media.find((m) => m.id === id);
export const trackOf = (c) => trackById(c.trackId);
export const mediaOf = (c) => mediaById(c.mediaId);
export function seqDuration() {
  let d = 0;
  for (const c of state.project.clips) d = Math.max(d, c.start + c.dur);
  return d;
}

// Timecode as editors write it: hours:minutes:seconds:frames, e.g. 00:01:07:12.
export function tc(t, f = fps()) {
  const total = Math.max(0, Math.round(t * f));
  const ff = total % f;
  const s = Math.floor(total / f);
  const pad = (n) => String(n).padStart(2, '0');
  return pad(Math.floor(s / 3600)) + ':' + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60) + ':' + pad(ff);
}
export function shortDur(sec) {
  if (!Number.isFinite(sec)) return '';
  const s = Math.round(sec * 10) / 10;
  if (s < 60) return s.toFixed(1) + ' s';
  return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
}

// ---------- history ----------
let past = [];
let future = [];
let present = '';

export function setProject(p) {
  state.project = p;
  state.sel.clear();
  state.gapSel = null;
  state.binSel = null;
  state.playhead = 0;
  past = []; future = [];
  present = JSON.stringify(p);
  state.rev++;
  scheduleSave();
  emit('project');
  emit('selection');
  emit('playhead');
}

// Call after changing state.project. Records an undo step if anything changed.
export function commit() {
  state.rev++;
  const s = JSON.stringify(state.project);
  if (s !== present) {
    past.push(present);
    if (past.length > 300) past.shift();
    present = s;
    future = [];
    scheduleSave();
  }
  emit('project');
}
// Rolls an uncommitted change back (a cancelled drag, for example).
export function revert() {
  state.project = JSON.parse(present);
  state.rev++;
  emit('project');
}
function restore(json) {
  present = json;
  state.project = JSON.parse(json);
  state.rev++;
  for (const id of [...state.sel]) if (!clipById(id)) state.sel.delete(id);
  state.gapSel = null;
  scheduleSave();
  emit('project');
  emit('selection');
}
export function undo() {
  if (!past.length) return false;
  future.push(present);
  restore(past.pop());
  return true;
}
export function redo() {
  if (!future.length) return false;
  past.push(present);
  restore(future.pop());
  return true;
}
export const canUndo = () => past.length > 0;
export const canRedo = () => future.length > 0;

// ---------- autosave (this browser only) ----------
let saveTimer = 0;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 250);
}
function saveNow() {
  saveTimer = 0;
  try {
    localStorage.setItem(SAVE_KEY, present);
    emit('saved', true);
  } catch { emit('saved', false); }
}
// A reload or a closed tab inside that quarter second must not lose the last edit.
if (typeof window !== 'undefined') {
  const flush = () => { if (saveTimer) { clearTimeout(saveTimer); saveNow(); } };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
}
export function loadAutosave() {
  try {
    const s = localStorage.getItem(SAVE_KEY);
    return s ? JSON.parse(s) : null;
  } catch { return null; }
}
export const projectJson = () => JSON.stringify(state.project, null, 1);
