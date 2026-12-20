// Timeline panel: tools palette, header block, time ruler, track headers, clip lanes and the zoom bar.
//
// initTimeline() builds everything inside #timeline. The lanes are one canvas the size of the visible
// area: there is no element per clip. A frame is painted only when something changed, and only the
// clips in view are touched (each track keeps its clips sorted, so they are found by bisection).
// The playhead, snap line and razor line are thin elements laid over the canvas, so playback moves one
// element instead of repainting. All pointer work runs through one `drag` object at a time; while a
// drag is in progress the project is not touched: the canvas shows a preview and the edit is applied
// once, on release.

import { state, on, emit, EPS, q, fps, tc, clipEnd, commit } from './store.js';
import * as ed from './edits.js';
import * as trims from './trims.js';
import { rt } from './media.js';
import { seek, pause } from './player.js';
import { h } from './ui.js';
import { clipThumb, mediaThumb, holdThumbs } from './thumbs.js';

const MIN_PPS = 0.02;             // widest zoom: pixels per second
const MAX_FRAME_PX = 24;          // closest zoom: pixels per frame
const SNAP_PX = 8;
const EDGE_PX = 7;                // how far inside a clip its edge can be grabbed
const NEAR_PX = 3;                // and how far outside
const DRAG_PX = 4;                // pointer travel before a press becomes a drag
const TINY_PX = 4;                // clips narrower than this are drawn as plain merged bars
const RULER_H = 52;
const DIVIDER = 3;                // gap between the video and the audio tracks
const TRACK_H = { S: 24, M: 38, L: 64 };
const HANDLE = 13;                // width of a zoom bar end handle
const LANES = 1, RULER = 2, CHROME = 4, ALL = 7;
const PREFS_KEY = 'cutroom.timeline.v1';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const maxPps = () => MAX_FRAME_PX * fps();

// ---------- icons and cursors (own drawings, 24-unit grid) ----------
const svg = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICON = {
  select: svg('<path d="M6 3.5 18.5 13l-5.6.9 3.2 6-2.3 1.2-3.2-6L6 19z" fill="currentColor" stroke="none"/>'),
  trackfwd: svg('<rect x="3" y="6.5" width="7.5" height="11" rx="1" stroke-dasharray="2.2 2.2"/><path d="M13 12h8"/><path d="m17.5 8.5 3.5 3.5-3.5 3.5"/>'),
  ripple: svg('<path d="M6 4.5h4.5v15H6"/><path d="M13.5 12H21"/><path d="m18 9 3 3-3 3"/>'),
  roll: svg('<path d="M12 4.5v15"/><path d="M8.5 4.5h7M8.5 19.5h7"/><path d="M9 12H3"/><path d="m5.5 9.5-2.5 2.5 2.5 2.5"/><path d="M15 12h6"/><path d="m18.5 9.5 2.5 2.5-2.5 2.5"/>'),
  razor: svg('<path d="M4 15.5 15 4.5l4.5 4.5-11 11H4z"/><path d="m12 7.5 4.5 4.5"/>'),
  slip: svg('<path d="M4 5v14M20 5v14"/><path d="M8 12h8"/><path d="m10.5 9.5-2.5 2.5 2.5 2.5"/><path d="m13.5 9.5 2.5 2.5-2.5 2.5"/>'),
  slide: svg('<rect x="8.5" y="7" width="7" height="10" rx="1"/><path d="M6 12H2.5"/><path d="m4.5 10-2 2 2 2"/><path d="M18 12h3.5"/><path d="m19.5 10 2 2-2 2"/>'),
  hand: svg('<path d="M8 13V6.5a1.5 1.5 0 0 1 3 0V11"/><path d="M11 6V4.5a1.5 1.5 0 0 1 3 0V11"/><path d="M14 6.5a1.5 1.5 0 0 1 3 0V12"/><path d="M17 9a1.5 1.5 0 0 1 3 0v5a7 7 0 0 1-7 7h-1.2a6 6 0 0 1-4.7-2.3L4 14.7a1.6 1.6 0 0 1 2.4-2.1L8 14.2"/>'),
  zoom: svg('<circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 5.5 5.5"/>'),
  type: svg('<path d="M5 7.5V5h14v2.5"/><path d="M12 5v14"/><path d="M9 19h6"/>'),
  snap: svg('<path d="M5 4v8a7 7 0 0 0 14 0V4h-4v8a3 3 0 0 1-6 0V4z"/><path d="M5 8h4M15 8h4"/>'),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'),
  marker: svg('<path d="M7 4h10v9.5L12 19.5 7 13.5z"/>'),
  wrench: svg('<path d="M14.5 5.5a4.5 4.5 0 0 0-5.9 5.9L3.5 16.5v4h4l5.1-5.1a4.5 4.5 0 0 0 5.9-5.9l-3 3-2.5-.5-.5-2.5z"/>'),
  plus: svg('<path d="M6 12h12M12 6v12"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  unlock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.5-2"/>'),
  eye: svg('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>'),
  eyeOff: svg('<path d="M4 4l16 16"/><path d="M9.6 6A9 9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.9 3.7M6.3 7.6A16 16 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 3.6-.8"/>'),
};
const TOOLS = [
  ['select', 'Selection tool', 'V'], ['trackfwd', 'Track select forward tool', 'A'], ['ripple', 'Ripple edit tool', 'B'],
  ['roll', 'Rolling edit tool', 'N'], ['razor', 'Razor tool', 'C'], ['slip', 'Slip tool', 'Y'], ['slide', 'Slide tool', 'U'],
  ['hand', 'Hand tool', 'H'], ['zoom', 'Zoom tool', 'Z'], ['type', 'Type tool', 'T'],
];
// Pointer shapes: a dark underlay and a coloured line, so they read on any clip colour.
function cursor(d, color, hx, hy, fallback) {
  const art = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round">`
    + `<path d="${d}" stroke="#000" stroke-opacity=".7" stroke-width="4.2"/><path d="${d}" stroke="${color}" stroke-width="2"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(art)}") ${hx} ${hy}, ${fallback}`;
}
let CUR = {};
function buildCursors() {
  const inEdge = 'M15 4h-4v16h4M13 12h8m-3-3 3 3-3 3', outEdge = 'M9 4h4v16H9M11 12H3m3-3-3 3 3 3';
  CUR = {
    trimL: cursor(inEdge, C.trim, 11, 12, 'w-resize'), trimR: cursor(outEdge, C.trim, 13, 12, 'e-resize'),
    rippleL: cursor(inEdge, C.ripple, 11, 12, 'w-resize'), rippleR: cursor(outEdge, C.ripple, 13, 12, 'e-resize'),
    roll: cursor('M12 4v16M8.5 4h7M8.5 20h7M9 12H2.5m2.5-2.5L2.5 12 5 14.5M15 12h6.5M19 9.5l2.5 2.5-2.5 2.5', C.trim, 12, 12, 'col-resize'),
    razor: cursor('M12 2.5v19M12 8.5l6.5-3v9l-6.5-3', '#fff', 12, 12, 'crosshair'),
    slip: cursor('M5 5v14M19 5v14M8.5 12h7M10.5 9.5 8 12l2.5 2.5M13.5 9.5 16 12l-2.5 2.5', '#fff', 12, 12, 'ew-resize'),
    slide: cursor('M9.5 7.5h5v9h-5zM7 12H2.5m2-2-2 2 2 2M17 12h4.5m-2-2 2 2-2 2', '#fff', 12, 12, 'ew-resize'),
    trackfwd: cursor('M3.5 12h13m-4-4 4 4-4 4M20 6v12', '#fff', 4, 12, 'e-resize'),
  };
}

// ---------- module state ----------
let hooks = {};
let root, tcBtn, headsEl, headsInner, viewEl, rulerCv, lanesCv, rctx, lctx;
let playheadEl, snapEl, razorEl, marqueeEl, tipEl, barEl, thumbEl, vbarEl, vthumbEl, menuEl;
const toolBtns = new Map();
let snapBtn, linkBtn;

const view = { w: 0, h: 0, barW: 0, dpr: 1, hair: 1, scrollX: 0, scrollY: 0, pending: null };
const prefs = { thumbs: true, waves: true, heights: 'M' };
const ix = { stale: true, rows: [], rowById: new Map(), byId: new Map(), links: new Map(), media: new Map(), dur: 0, height: 0 };
const overlay = { snap: null, razor: null };   // times of the snap and razor lines, or null
const stats = { draws: 0, last: 0, max: 0, total: 0, event: 0 };   // time spent here, for the performance tests

let C = null;                 // colours and fonts read from the page's tokens
let drag = null;              // the gesture in progress
let hover = null;             // { clip, side, mode, cut } while the pointer is on a trimmable edge
let ghost = null;             // { time, dur, tracks } while media is dragged over the lanes
let dropTarget = null;
let dirty = 0, rafId = 0;
let box = null;               // cached client rectangle of the lanes canvas
let headSig = '';
let fitBefore = null;         // zoom to return to when "zoom to sequence" is pressed twice

// =====================================================================================================
// set-up
// =====================================================================================================
export function initTimeline(h_) {
  hooks = h_ || {};
  loadPrefs();
  build(document.querySelector('#timeline'));
  readTheme();
  buildCursors();

  on('project', onProject);
  on('live', () => { ix.stale = true; invalidate(LANES); });
  on('media', () => invalidate(LANES));
  on('selection', () => invalidate(LANES));
  on('thumb', () => invalidate(LANES));
  on('peaks', (id) => { pyramids.delete(id); invalidate(LANES); });
  on('playhead', onPlayhead);
  on('playstate', onPlayhead);
  on('tool', paintTools);
  on('targets', syncHeads);

  new ResizeObserver(measure).observe(viewEl);
  new ResizeObserver(() => { root.classList.toggle('tlx-narrow', root.clientWidth < 560); }).observe(root);
  window.addEventListener('resize', () => { box = null; });
  window.addEventListener('scroll', () => { box = null; }, true);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { textW.clear(); invalidate(ALL); });
  paintTools();
}

function build(panel) {
  const tools = h('div', { class: 'tlx-tools', role: 'radiogroup', 'aria-label': 'Tools' });
  for (const [id, label, key] of TOOLS) {
    const b = h('button', {
      type: 'button', class: 'tlx-tool', id: 'tlx-tool-' + id, 'data-tool': id, role: 'radio',
      title: `${label} (${key})`, 'aria-label': label, html: ICON[id], onclick: () => command('tool.' + id, () => { state.tool = id; emit('tool'); }),
    });
    toolBtns.set(id, b);
    tools.append(b);
  }

  const iconBtn = (id, title, icon, onclick, pressed) => h('button', {
    type: 'button', class: 'tlx-btn', id, title, 'aria-label': title, html: icon, onclick, 'aria-pressed': pressed ? 'false' : null,
  });
  tcBtn = h('button', { type: 'button', class: 'tlx-tc', id: 'tlx-tc', title: 'Playhead position. Click to type a time', text: '00:00:00:00', onclick: editTimecode });
  snapBtn = iconBtn('tlx-snap', 'Snap in timeline (S)', ICON.snap, () => command('seq.snap', () => { state.snap = !state.snap; emit('tool'); }), true);
  linkBtn = iconBtn('tlx-linked', 'Linked selection', ICON.link, () => command('seq.linked', () => { state.linked = !state.linked; emit('tool'); }), true);
  const corner = h('div', { class: 'tlx-corner' }, tcBtn, h('div', { class: 'tlx-corner-row' },
    snapBtn, linkBtn,
    iconBtn('tlx-marker', 'Add marker (M)', ICON.marker, () => command('marker.add', () => { trims.addMarker(q(state.playhead)); commit(); })),
    iconBtn('tlx-settings', 'Timeline display settings', ICON.wrench, toggleSettings),
    iconBtn('tlx-add-tracks', 'Add a video and an audio track', ICON.plus, () => { if (hooks.addTracks) hooks.addTracks(); else { trims.addTrackPair(); commit(); } })));

  headsInner = h('div', { class: 'tlx-heads-inner' });
  headsEl = h('div', { class: 'tlx-heads' }, headsInner);

  rulerCv = h('canvas', { class: 'tlx-ruler', id: 'tlx-ruler', 'aria-label': 'Time ruler: drag to move the playhead' });
  lanesCv = h('canvas', { class: 'tlx-lanes', id: 'tlx-lanes', 'aria-label': 'Track lanes' });
  playheadEl = h('div', { class: 'tlx-playhead', id: 'tlx-playhead', hidden: true }, h('i'));
  snapEl = h('div', { class: 'tlx-snapline', hidden: true });
  razorEl = h('div', { class: 'tlx-razorline', hidden: true });
  marqueeEl = h('div', { class: 'tlx-marquee', hidden: true });
  vthumbEl = h('div', { class: 'tlx-vthumb' });
  vbarEl = h('div', { class: 'tlx-vbar', id: 'tlx-vbar', hidden: true }, vthumbEl);
  viewEl = h('div', { class: 'tlx-view' }, rulerCv, lanesCv, snapEl, razorEl, playheadEl, marqueeEl, vbarEl);
  rctx = rulerCv.getContext('2d', { alpha: false });
  lctx = lanesCv.getContext('2d', { alpha: false });

  thumbEl = h('div', {
    class: 'tlx-zoom-thumb', id: 'tlx-zoom-thumb', tabIndex: 0, role: 'scrollbar', 'aria-orientation': 'horizontal', 'aria-label': 'Timeline scroll and zoom',
    title: 'Drag to scroll. Drag an end to zoom',
  }, h('span', { class: 'tlx-zoom-handle', 'data-handle': 'l', title: 'Drag to zoom' }), h('span', { class: 'tlx-zoom-handle', 'data-handle': 'r', title: 'Drag to zoom' }));
  barEl = h('div', { class: 'tlx-zoombar', id: 'tlx-zoombar' }, thumbEl);

  tipEl = h('div', { class: 'tlx-tip', hidden: true });
  const body = h('div', { class: 'tlx-body' },
    corner, headsEl, h('div', { class: 'tlx-foot' }), viewEl, barEl,
    h('div', { class: 'tlx-meters-top' }), h('div', { id: 'meters', class: 'tlx-meters' }), h('div', { class: 'tlx-meters-foot' }));
  root = h('div', { class: 'tlx' }, tools, body, tipEl);
  root.style.setProperty('--tlx-ruler-h', RULER_H + 'px');
  root.style.setProperty('--tlx-track-h', TRACK_H[prefs.heights] + 'px');
  panel.append(root);

  lanesCv.addEventListener('pointerdown', onLanesDown);
  lanesCv.addEventListener('pointermove', onLanesHover);
  lanesCv.addEventListener('pointerleave', () => { if (!drag) { setHover(null); setRazor(null); } });
  lanesCv.addEventListener('dblclick', onLanesDouble);
  lanesCv.addEventListener('contextmenu', onLanesMenu);
  rulerCv.addEventListener('pointerdown', onRulerDown);
  rulerCv.addEventListener('pointermove', onRulerHover);
  rulerCv.addEventListener('contextmenu', onRulerMenu);
  barEl.addEventListener('pointerdown', onBarDown);
  thumbEl.addEventListener('keydown', onBarKey);
  vbarEl.addEventListener('pointerdown', onVbarDown);
  headsEl.addEventListener('click', onHeadClick);
  headsEl.addEventListener('dblclick', (e) => { const name = e.target.closest('.tlx-name'); if (name) renameTrack(name); });
  headsEl.addEventListener('keydown', (e) => {
    const name = e.target.closest('.tlx-name');
    if (name && e.target === name && (e.key === 'Enter' || e.key === 'F2')) { e.preventDefault(); e.stopPropagation(); renameTrack(name); }
  });
  for (const el of [lanesCv, rulerCv, barEl, headsEl]) el.addEventListener('wheel', onWheel, { passive: false });
  // One place for every gesture: whichever element took the pointer, its moves and release arrive here.
  root.addEventListener('pointermove', (e) => { if (drag && e.pointerId === drag.pointerId) { drag.last = pt(e); drag.move(drag.last); } });
  root.addEventListener('pointerup', (e) => { if (drag && e.pointerId === drag.pointerId) endDrag(pt(e)); });
  root.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.pointerId) cancelDrag(); });
  root.addEventListener('lostpointercapture', (e) => { if (drag && e.pointerId === drag.pointerId) cancelDrag(); });
}

// A button runs the shell's command when there is one, so menus, keys and buttons stay in step.
function command(id, fallback) {
  if (!(hooks.run && hooks.run(id) !== false)) fallback();
}

function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    prefs.thumbs = saved.thumbs !== false; prefs.waves = saved.waves !== false;
    if (TRACK_H[saved.heights]) prefs.heights = saved.heights;
  } catch { /* storage is off: defaults */ }
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* storage is off */ }
}

// ---------- colours ----------
let probe = null;
// Any CSS colour as [r, g, b], by painting one pixel with it.
function rgbOf(cssColour) {
  if (!probe) { const cv = document.createElement('canvas'); cv.width = cv.height = 1; probe = cv.getContext('2d', { willReadFrequently: true }); }
  probe.fillStyle = '#000'; probe.fillStyle = cssColour;
  probe.fillRect(0, 0, 1, 1);
  const d = probe.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2]];
}
const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k));
const css = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
const luma = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
const WHITE = [255, 255, 255], BLACK = [0, 0, 0];

function readTheme() {
  const cs = getComputedStyle(root);
  const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  const ink = rgbOf(v('--ink', '#141414')), panel = rgbOf(v('--panel', '#1f1f1f')), line = rgbOf(v('--line', '#383838'));
  const text = rgbOf(v('--text', '#dcdcdc')), muted = rgbOf(v('--muted', '#8e8e8e'));
  const laneRgb = mix(ink, panel, 0.4);
  C = {
    laneRgb, lane: css(laneRgb), rowLine: css(mix(laneRgb, line, 0.55)), divider: css(panel),
    ruler: css(panel), rulerLine: css(line), tick: css(mix(panel, muted, 0.55)), label: css(muted),
    range: `rgba(${text[0]},${text[1]},${text[2]},0.16)`, rangeEdge: css(mix(muted, text, 0.5)),
    accent: v('--accent', '#2d8ceb'),
    trim: v('--tlx-trim', '#e5484d'), ripple: v('--tlx-ripple', '#f2c83c'), marker: v('--tlx-marker', '#4cb866'),
    selLine: css(WHITE), inkLight: css(WHITE), inkDark: css(mix(ink, BLACK, 0.3)),
    hatchOffline: v('--tlx-hatch-offline', 'rgba(0,0,0,0.42)'), hatchLocked: v('--tlx-hatch-locked', 'rgba(255,255,255,0.07)'),
    hatchGap: v('--tlx-hatch-gap', 'rgba(255,255,255,0.28)'),
    kind: {
      video: v('--clip-video', '#5a63d8'), audio: v('--clip-audio', '#2f9a79'),
      image: v('--clip-image', '#a48be0'), text: v('--clip-text', '#c0507e'),
    },
    clipFont: `500 11px ${v('--font-ui', 'system-ui, sans-serif')}`,
    rulerFont: `400 10px ${v('--font-mono', 'ui-monospace, Menlo, Consolas, monospace')}`,
  };
  palettes.clear(); patterns.clear(); textW.clear();
}

// The shades one clip colour is drawn in.
const palettes = new Map();
function paletteOf(base) {
  let p = palettes.get(base);
  if (p) return p;
  const rgb = rgbOf(base);
  const grey = Math.round(luma(rgb) * 255);
  const sel = mix(rgb, WHITE, 0.45);
  const off = mix(mix(rgb, [grey, grey, grey], 0.85), C.laneRgb, 0.5);     // disabled: grey and sunk into the lane
  const inkOn = (c) => (luma(c) > 0.55 ? C.inkDark : C.inkLight);
  p = {
    fill: css(rgb), sel: css(sel), off: css(off),
    wave: css(mix(rgb, BLACK, 0.45)), selWave: css(mix(sel, BLACK, 0.45)), offWave: css(mix(off, BLACK, 0.35)),
    ink: inkOn(rgb), selInk: inkOn(sel), offInk: css(mix(off, WHITE, 0.45)),
  };
  palettes.set(base, p);
  return p;
}
// A clip label counts as a colour only if the browser can read it as one.
const labels = new Map();
function labelColour(label) {
  let v = labels.get(label);
  if (v === undefined) { v = window.CSS && CSS.supports('color', label) ? label : null; labels.set(label, v); }
  return v;
}

// Diagonal hatches, built at screen resolution so they stay crisp, and moved with the content.
const patterns = new Map();
function pattern(name) {
  let p = patterns.get(name);
  if (!p) {
    const n = Math.max(4, Math.round(8 * view.dpr));
    const cv = document.createElement('canvas'); cv.width = cv.height = n;
    const g = cv.getContext('2d');
    g.strokeStyle = name === 'offline' ? C.hatchOffline : name === 'gap' ? C.hatchGap : C.hatchLocked;
    g.lineWidth = (name === 'locked' ? 1 : 2.2) * view.dpr;
    g.beginPath();
    for (const o of [-n, 0, n]) { g.moveTo(o, n); g.lineTo(o + n, 0); }
    g.stroke();
    p = lctx.createPattern(cv, 'repeat');
    patterns.set(name, p);
  }
  const k = 1 / view.dpr;
  p.setTransform(new DOMMatrix([k, 0, 0, k, -(view.scrollX % 8), -(view.scrollY % 8)]));
  return p;
}

// =====================================================================================================
// sizes, index, scrolling and zoom
// =====================================================================================================
// The only place layout is read. Runs when the panel is resized, never while drawing.
function measure() {
  const dpr = window.devicePixelRatio || 1;
  view.dpr = dpr;
  view.hair = Math.max(1, Math.round(dpr)) / dpr;
  view.w = viewEl.clientWidth;
  view.h = Math.max(0, viewEl.clientHeight - RULER_H);
  view.barW = barEl.clientWidth;
  for (const [cv, hgt] of [[rulerCv, RULER_H], [lanesCv, view.h]]) {
    cv.width = Math.max(1, Math.round(view.w * dpr)); cv.height = Math.max(1, Math.round(hgt * dpr));
    cv.style.width = view.w + 'px'; cv.style.height = hgt + 'px';
  }
  box = null;
  patterns.clear();
  if (view.pending && view.w > 0 && state.project) { const run = view.pending; view.pending = null; run(); }
  invalidate(ALL);
}

function laneBox() {
  return (box ||= lanesCv.getBoundingClientRect());
}

// Per-track sorted clip lists and the look-ups every gesture needs. Rebuilt lazily after a change.
function index() {
  if (!ix.stale) return ix;
  ix.stale = false;
  const p = state.project;
  const lists = new Map(p.tracks.map((t) => [t.id, []]));
  ix.byId = new Map(); ix.links = new Map();
  ix.media = new Map(p.media.map((m) => [m.id, m]));
  let dur = 0;
  for (const c of p.clips) {
    const list = lists.get(c.trackId);
    if (!list) continue;
    list.push(c);
    ix.byId.set(c.id, c);
    if (c.linkId) { const group = ix.links.get(c.linkId); if (group) group.push(c); else ix.links.set(c.linkId, [c]); }
    if (c.start + c.dur > dur) dur = c.start + c.dur;
  }
  const anySolo = p.tracks.some((t) => t.kind === 'audio' && t.solo);
  const hgt = TRACK_H[prefs.heights];
  let y = 0;
  ix.rows = []; ix.rowById = new Map();
  p.tracks.forEach((t, i) => {
    if (i && t.kind !== p.tracks[i - 1].kind) y += DIVIDER;
    const row = {
      track: t, index: i, y, h: hgt, list: lists.get(t.id).sort((a, b) => a.start - b.start),
      dim: t.kind === 'video' ? t.hidden : t.muted || (anySolo && !t.solo),
    };
    ix.rows.push(row); ix.rowById.set(t.id, row);
    y += hgt;
  });
  ix.dur = dur; ix.height = y;
  return ix;
}
// Index of the last clip that starts at or before t, or -1.
function lastStartAt(list, t) {
  let lo = 0, hi = list.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].start <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}
const rowOf = (c) => ix.rowById.get(c.trackId);
const isLocked = (c) => rowOf(c).track.locked;
const partnersOf = (c) => (c.linkId ? ix.links.get(c.linkId) || [c] : [c]);
// What a click on this clip selects: the clip and what is linked to it, or just the clip.
function linkedIds(clip, single) {
  return new Set(single || !state.linked ? [clip.id] : partnersOf(clip).map((c) => c.id));
}
function withPartners(ids) {
  const out = new Set(ids);
  for (const id of ids) { const c = ix.byId.get(id); if (c) for (const p of partnersOf(c)) out.add(p.id); }
  return out;
}

const xOf = (t) => t * state.pps - view.scrollX;                  // time -> x inside the lanes canvas
const tOf = (x) => (x + view.scrollX) / state.pps;
const snapPx = (v) => Math.round(v * view.dpr) / view.dpr;        // onto whole screen pixels
const contentEnd = () => Math.max(index().dur, state.playhead, 1);

function invalidate(what) {
  dirty |= what;
  if (!rafId) rafId = requestAnimationFrame(frame);
}

function setScroll(x, y) {
  if (!state.project) return false;
  // During a drag the view may run past the end, so clips can be carried there.
  const maxX = drag ? Infinity : Math.max(0, contentEnd() * state.pps - view.w * 0.3);
  x = snapPx(clamp(x, 0, maxX));
  y = snapPx(clamp(y, 0, Math.max(0, index().height - view.h)));
  if (x === view.scrollX && y === view.scrollY) return false;
  view.scrollX = x; view.scrollY = y;
  holdThumbs();
  invalidate(ALL);
  return true;
}

export function setZoom(pps, anchorT, anchorPx) {
  if (!state.project) return;
  if (!view.w) { view.pending = () => setZoom(pps, anchorT, anchorPx); return; }
  pps = clamp(pps, MIN_PPS, maxPps());
  if (anchorT == null) {
    // Zoom around the playhead when it is in view, otherwise around the middle.
    const x = xOf(state.playhead);
    if (x >= 0 && x <= view.w) { anchorT = state.playhead; anchorPx = x; }
    else { anchorPx = view.w / 2; anchorT = tOf(anchorPx); }
  }
  state.pps = pps;
  view.scrollX = -1;                      // force setScroll to take the new place
  setScroll(anchorT * pps - anchorPx, view.scrollY);
  invalidate(ALL);
}
export const zoomBy = (factor) => setZoom(state.pps * factor);
const fitPps = () => clamp((view.w - 40) / Math.max(index().dur, 2), MIN_PPS, maxPps());
export function zoomFit() {
  if (!state.project) return;
  if (!view.w) { view.pending = zoomFit; return; }
  setZoom(fitPps(), 0, 0);
}
// The usual "\" key: fit the whole sequence, and on a second press go back to the zoom before it.
export function zoomFitToggle() {
  if (!state.project || !view.w) return;
  const fitted = Math.abs(state.pps - fitPps()) < 1e-6 && view.scrollX === 0;
  if (fitted && fitBefore) { const b = fitBefore; fitBefore = null; setZoom(b.pps, b.t, 0); return; }
  if (!fitted) fitBefore = { pps: state.pps, t: tOf(0) };
  zoomFit();
}
// A good first view: short cuts whole, long cuts zoomed to their first minute or so.
export function zoomHome() {
  if (!state.project) return;
  if (!view.w) { view.pending = zoomHome; return; }
  if (index().dur <= 150) zoomFit(); else setZoom((view.w - 40) / 75, 0, 0);
}
function zoomToRange(a, b) {
  const pps = clamp(view.w / Math.max(b - a, 1e-3), MIN_PPS, maxPps());
  state.pps = pps;
  view.scrollX = -1;
  setScroll(a * pps, view.scrollY);
  invalidate(ALL);
}
// Puts time t at the left edge of the lanes.
export function scrollToTime(t) {
  setScroll(Math.max(0, t) * state.pps, view.scrollY);
}
// Brings the playhead into view if it is outside it.
export function revealPlayhead() {
  if (!state.project || !view.w) return;
  const x = xOf(state.playhead);
  if (x > view.w - 12) setScroll(state.playhead * state.pps - view.w + 90, view.scrollY);
  else if (x < 0) setScroll(state.playhead * state.pps - 90, view.scrollY);
}
export function setTrackHeights(size) {
  if (!TRACK_H[size] || !root) return;
  prefs.heights = size;
  savePrefs();
  root.style.setProperty('--tlx-track-h', TRACK_H[size] + 'px');
  ix.stale = true; headSig = '';
  if (state.project) syncHeads();
  invalidate(ALL);
}

function onWheel(e) {
  if (!state.project) return;
  e.preventDefault();
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? view.w : 1;
  const dx = e.deltaX * unit, dy = e.deltaY * unit;
  if (e.altKey || e.ctrlKey || e.metaKey) {
    const x = clamp(e.clientX - laneBox().left, 0, view.w);
    setZoom(state.pps * Math.exp(-dy * 0.0035), Math.max(0, tOf(x)), x);
  } else if (e.currentTarget === headsEl) setScroll(view.scrollX, view.scrollY + dy);
  else setScroll(view.scrollX + (Math.abs(dx) > Math.abs(dy) ? dx : dy), view.scrollY);   // a plain wheel moves through time
}

// =====================================================================================================
// drawing
// =====================================================================================================
function frame() {
  rafId = 0;
  if (!state.project || !root || !view.w) return;
  if ((window.devicePixelRatio || 1) !== view.dpr) measure();
  const t0 = performance.now();
  index();
  if (!drag) setScroll(view.scrollX, view.scrollY);        // the content may have shrunk under the view
  const what = dirty;
  dirty = 0;
  if (what & LANES) drawLanes();
  if (what & RULER) drawRuler();
  if (what & CHROME) { placeLines(); syncBars(); }
  if (what) {
    const ms = performance.now() - t0;
    stats.draws++; stats.last = ms; stats.total += ms;
    if (ms > stats.max) stats.max = ms;
  }
}

const look = { kind: 'video', m: undefined, pal: null };      // scratch: how the clip being drawn looks
function lookAt(c, audio) {
  const m = c.mediaId == null ? undefined : ix.media.get(c.mediaId);
  look.m = m;
  look.kind = audio ? 'audio' : c.text ? 'text' : m && m.kind === 'image' ? 'image' : 'video';
  look.pal = paletteOf((c.label && labelColour(c.label)) || C.kind[look.kind]);
}

function drawLanes() {
  const g = lctx, { w, h: hgt, dpr } = view, pps = state.pps;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.globalAlpha = 1;
  g.fillStyle = C.lane;
  g.fillRect(0, 0, w, hgt);
  g.font = C.clipFont; g.textBaseline = 'middle'; g.textAlign = 'left';
  const tA = view.scrollX / pps, tB = (view.scrollX + w) / pps;
  const hidden = drag && drag.preview && !drag.copy ? drag.preview : null;
  for (const row of ix.rows) {
    const y = row.y - view.scrollY;
    if (y + row.h <= 0 || y >= hgt) continue;
    drawRow(g, row, y, tA, tB, hidden);
    const next = ix.rows[row.index + 1];
    if (next && next.y > row.y + row.h) { g.fillStyle = C.divider; g.fillRect(0, y + row.h, w, next.y - row.y - row.h); }
  }
  drawGapSelection(g);
  if (ghost) drawGhost(g);
  if (drag && drag.preview) drawPreview(g);
  drawBrackets(g);
}

function drawRow(g, row, y, tA, tB, hidden) {
  const { w, hair, dpr } = view, pps = state.pps, sx = view.scrollX;
  const audio = row.track.kind === 'audio';
  g.fillStyle = C.rowLine;
  g.fillRect(0, y + row.h - hair, w, hair);
  const list = row.list, n = list.length;
  const top = y + 1, hgt = row.h - 2 - hair;
  let i = Math.max(0, lastStartAt(list, tA));
  // Clips only a few pixels wide are merged into plain bars: at a wide zoom that is most of them.
  let runFill = null, runX0 = 0, runX1 = 0;
  if (row.dim) g.globalAlpha = 0.4;
  for (; i < n; i++) {
    const c = list[i];
    if (c.start >= tB) break;
    if (c.start + c.dur <= tA || (hidden && hidden.has(c.id))) continue;
    lookAt(c, audio);
    const sel = state.sel.has(c.id);
    const x0 = Math.round((c.start * pps - sx) * dpr) / dpr, x1 = Math.round(((c.start + c.dur) * pps - sx) * dpr) / dpr;
    if (x1 - x0 < TINY_PX) {
      const fill = c.enabled === false ? look.pal.off : sel ? look.pal.sel : look.pal.fill;
      const end = Math.max(x1, x0 + hair);
      if (fill === runFill && x0 <= runX1) { if (end > runX1) runX1 = end; continue; }
      if (runFill) { g.fillStyle = runFill; g.fillRect(runX0, top, runX1 - runX0, hgt); }
      runFill = fill; runX0 = x0; runX1 = end;
      continue;
    }
    paintClip(g, c, c.in, c.dur, x0, x1, top, hgt, sel);
  }
  if (runFill) { g.fillStyle = runFill; g.fillRect(runX0, top, runX1 - runX0, hgt); }
  g.globalAlpha = 1;
  if (row.track.locked) { g.fillStyle = pattern('locked'); g.fillRect(0, y, w, row.h - hair); }
}

// Paints one clip between x0 and x1 (its place now: the clip's own, or a drag preview of it).
// `look` must describe the clip. inPt is the source time shown at its left edge, dur its length.
function paintClip(g, c, inPt, dur, x0, x1, top, hgt, sel) {
  const { hair } = view, { kind, m, pal } = look;
  const off = c.enabled === false;
  const w = Math.max(hair, x1 - x0 - hair);          // the last pixel column is the seam to the next clip
  g.fillStyle = off ? pal.off : sel ? pal.sel : pal.fill;
  if (w < 12) { g.fillRect(x0, top, w, hgt); return; }
  g.beginPath();
  if (g.roundRect) g.roundRect(x0, top, w, hgt, 2); else g.rect(x0, top, w, hgt);
  g.fill();
  const status = c.mediaId == null ? 'ready' : rt.get(c.mediaId)?.status;
  const offline = c.mediaId != null && (!status || status === 'missing' || status === 'error');
  if (offline) { g.fillStyle = pattern('offline'); g.fill(); }

  const strip = hgt >= 30;                           // room for a name line above the picture or waveform
  let textX = x0 + 5;
  if (kind === 'audio') {
    if (prefs.waves && !offline) drawWave(g, c, inPt, x0, w, strip ? top + 15 : top + 2, strip ? hgt - 16 : hgt - 3, off ? pal.offWave : sel ? pal.selWave : pal.wave);
  } else if (prefs.thumbs && kind !== 'text' && !offline && hgt >= 20) {
    const img = (kind === 'video' && w >= 48 ? clipThumb(c) : null) || mediaThumb(c.mediaId);
    if (img) {
      const th = hgt - 2, tw = Math.round((th * img.width) / img.height);
      if (w >= tw + 22) {
        if (x0 + tw + 1 > 0) { if (off) g.globalAlpha *= 0.5; g.drawImage(img, x0 + 1, top + 1, tw, th); if (off) g.globalAlpha *= 2; }
        textX = x0 + tw + 6;
      }
    }
  }
  if (w >= 26) {
    // The name stays readable when the clip's head has scrolled off to the left.
    const left = Math.max(textX, 5), right = Math.min(x0 + w, view.w) - 4;
    if (right - left > 8) drawText(g, clipName(c, m, kind), left, strip ? top + 8.5 : top + hgt / 2 + 0.5, right - left, off ? pal.offInk : sel ? pal.selInk : pal.ink);
  }
  // A white corner marks an edge that sits on the first or last frame of its media: no more to trim out.
  if (m && m.kind !== 'image' && w >= 16) {
    g.fillStyle = C.selLine;
    if (inPt <= EPS) { g.beginPath(); g.moveTo(x0, top); g.lineTo(x0 + 6, top); g.lineTo(x0, top + 6); g.fill(); }
    if (inPt + dur >= ed.mediaLength(m) - EPS) { g.beginPath(); g.moveTo(x0 + w, top); g.lineTo(x0 + w - 6, top); g.lineTo(x0 + w, top + 6); g.fill(); }
  }
  if (sel) {
    g.strokeStyle = C.selLine; g.lineWidth = hair;
    g.beginPath();
    if (g.roundRect) g.roundRect(x0 + hair / 2, top + hair / 2, w - hair, hgt - hair, 2); else g.rect(x0 + hair / 2, top + hair / 2, w - hair, hgt - hair);
    g.stroke();
  }
}

function clipName(c, m, kind) {
  if (c.name) return c.name;
  if (c.text) return String(c.text.content || 'Text').split('\n')[0];
  if (!m) return 'Missing media';
  return c.linkId ? m.name + (kind === 'audio' ? ' [A]' : ' [V]') : m.name;
}

const textW = new Map();
function drawText(g, text, x, y, maxW, color) {
  let w = textW.get(text);
  if (w === undefined) {
    if (textW.size > 4000) textW.clear();
    w = g.measureText(text).width;
    textW.set(text, w);
  }
  g.fillStyle = color;
  if (w <= maxW) { g.fillText(text, x, y); return; }
  g.save();
  g.beginPath(); g.rect(x, y - 9, maxW, 18); g.clip();
  g.fillText(text, x, y);
  g.restore();
}

// Waveform peaks at a quarter of the resolution each level down, so a zoomed-out column reads a
// handful of values instead of hundreds.
const pyramids = new Map();
function pyramid(mediaId, peaks) {
  let levels = pyramids.get(mediaId);
  if (!levels || levels[0] !== peaks) {
    levels = [peaks];
    for (let cur = peaks; cur.length > 64 && levels.length < 6;) {
      const next = new Float32Array(Math.ceil(cur.length / 4));
      for (let i = 0; i < cur.length; i++) { const j = i >> 2; if (cur[i] > next[j]) next[j] = cur[i]; }
      levels.push(next);
      cur = next;
    }
    pyramids.set(mediaId, levels);
  }
  return levels;
}

// The clip's sound as a filled shape rising from the bottom of the clip, scaled by its volume.
// Heights follow the square root of the level, so quiet speech still shows its shape.
function drawWave(g, c, inPt, x0, w, top, hgt, color) {
  const a = Math.max(x0, 0), b = Math.min(x0 + w, view.w);
  if (b - a < 2 || hgt < 4) return;
  const base = top + hgt;
  const r = rt.get(c.mediaId), peaks = r && r.peaks;
  g.fillStyle = color;
  if (c.mute || !peaks) { g.fillRect(a, base - 1, b - a, 1); return; }
  const levels = pyramid(c.mediaId, peaks);
  const pps = state.pps, rate = r.peaksRate || 100;
  let lv = 0, per = rate;                              // entries per second at the level in use
  while (lv < levels.length - 1 && per / pps > 3) { lv++; per /= 4; }
  const arr = levels[lv], len = arr.length;
  const gain = Math.min(2, c.vol == null ? 1 : c.vol);
  g.beginPath();
  g.moveTo(a, base);
  for (let x = a; x < b; x++) {
    const t = inPt + (x - x0) / pps;
    let i0 = Math.floor(t * per), i1 = Math.ceil((t + 1 / pps) * per);
    if (i0 < 0) i0 = 0;
    if (i1 <= i0) i1 = i0 + 1;
    if (i1 > len) i1 = len;
    let pk = 0;
    for (let i = i0; i < i1; i++) if (arr[i] > pk) pk = arr[i];
    const yy = base - Math.max(1, Math.sqrt(Math.min(1, pk * gain)) * hgt);
    g.lineTo(x, yy); g.lineTo(x + 1, yy);
  }
  g.lineTo(b, base);
  g.fill();
}

function drawGapSelection(g) {
  const gap = state.gapSel, row = gap && ix.rowById.get(gap.trackId);
  if (!row) return;
  const x0 = snapPx(xOf(gap.start)), x1 = snapPx(xOf(gap.end)), y = row.y - view.scrollY + 1, hgt = row.h - 2 - view.hair;
  if (x1 < 0 || x0 > view.w) return;
  g.fillStyle = pattern('gap');
  g.fillRect(x0, y, x1 - x0, hgt);
  g.strokeStyle = C.hatchGap; g.lineWidth = view.hair;
  g.strokeRect(x0 + view.hair / 2, y + view.hair / 2, x1 - x0 - view.hair, hgt - view.hair);
}

function drawGhost(g) {
  const x0 = snapPx(xOf(ghost.time)), x1 = snapPx(xOf(ghost.time + ghost.dur));
  for (const id of ghost.tracks) {
    const row = ix.rowById.get(id);
    if (!row) continue;
    const y = row.y - view.scrollY + 1, hgt = row.h - 2 - view.hair;
    g.globalAlpha = 0.22; g.fillStyle = C.selLine;
    g.fillRect(x0, y, x1 - x0, hgt);
    g.globalAlpha = 1; g.strokeStyle = C.accent; g.lineWidth = 2;
    g.strokeRect(x0 + 1, y + 1, Math.max(2, x1 - x0 - 2), hgt - 2);
  }
}

// The clips a drag is changing, at the places the drag would put them.
function drawPreview(g) {
  const { hair, w: vw, h: vh } = view;
  g.globalAlpha = drag.type === 'move' ? 0.85 : 1;
  for (const [id, geo] of drag.preview) {
    const c = ix.byId.get(id), row = c && ix.rowById.get(geo.trackId || c.trackId);
    if (!row) continue;
    const y = row.y - view.scrollY;
    const x0 = snapPx(xOf(geo.start)), x1 = snapPx(xOf(geo.start + geo.dur));
    if (y + row.h <= 0 || y >= vh || x1 < 0 || x0 > vw) continue;
    lookAt(c, row.track.kind === 'audio');
    if (x1 - x0 < TINY_PX) { g.fillStyle = look.pal.sel; g.fillRect(x0, y + 1, Math.max(hair, x1 - x0), row.h - 2 - hair); continue; }
    paintClip(g, c, geo.in, geo.dur, x0, x1, y + 1, row.h - 2 - hair, drag.type === 'move' || state.sel.has(id));
  }
  g.globalAlpha = 1;
  if (drag.insertAt != null) {
    // An insert drop: a line with teeth where time will open.
    const x = snapPx(xOf(drag.insertAt));
    g.fillStyle = C.selLine;
    g.fillRect(x, 0, hair, vh);
    for (const row of ix.rows) {
      const y = row.y - view.scrollY;
      g.beginPath(); g.moveTo(x, y + 3); g.lineTo(x + 6, y + row.h / 2); g.lineTo(x, y + row.h - 4); g.fill();
    }
  }
}

// Trim brackets: red for a plain trim, yellow for a ripple trim, one on each side of the cut for a roll.
function drawBrackets(g) {
  const list = drag && drag.brackets ? drag.brackets : hover ? hoverBrackets() : null;
  if (!list) return;
  for (const b of list) {
    const row = ix.rowById.get(b.trackId);
    if (!row) continue;
    const x = snapPx(xOf(b.t)), y = row.y - view.scrollY + 1, hgt = row.h - 2 - view.hair;
    const dir = b.side === 'l' ? 1 : -1;            // an in edge opens to the right, an out edge to the left
    g.fillStyle = b.color;
    g.fillRect(dir > 0 ? x : x - 3, y, 3, hgt);
    g.fillRect(dir > 0 ? x : x - 8, y, 8, 2);
    g.fillRect(dir > 0 ? x : x - 8, y + hgt - 2, 8, 2);
  }
}
function hoverBrackets() {
  const { clip, side, mode, cut } = hover;
  if (mode === 'roll') return [{ t: cut.right.start, trackId: clip.trackId, side: 'r', color: C.trim }, { t: cut.right.start, trackId: clip.trackId, side: 'l', color: C.trim }];
  return [{ t: side === 'l' ? clip.start : clipEnd(clip), trackId: clip.trackId, side, color: mode === 'ripple' ? C.ripple : C.trim }];
}

function drawRuler() {
  const g = rctx, { w, dpr, hair } = view, pps = state.pps, f = fps(), H = RULER_H;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = C.ruler;
  g.fillRect(0, 0, w, H);

  // The In to Out range.
  const marks = state.project.marks;
  if (marks && (marks.in != null || marks.out != null)) {
    const a = marks.in == null ? 0 : marks.in, b = marks.out == null ? Math.max(ix.dur, a) : marks.out;
    const xa = clamp(snapPx(xOf(a)), -4, w + 4), xb = clamp(snapPx(xOf(b)), -4, w + 4);
    g.fillStyle = C.range; g.fillRect(xa, 0, xb - xa, H);
    g.fillStyle = C.rangeEdge;
    if (marks.in != null) { g.fillRect(xa, 0, 2, H); g.fillRect(xa, 0, 6, 2); g.fillRect(xa, H - 3, 6, 2); }
    if (marks.out != null) { g.fillRect(xb - 2, 0, 2, H); g.fillRect(xb - 6, 0, 6, 2); g.fillRect(xb - 6, H - 3, 6, 2); }
  }

  // Ticks: a labelled major step wide enough for its timecode, split into minor steps of whole frames.
  g.font = C.rulerFont; g.textBaseline = 'middle'; g.textAlign = 'left';
  const need = g.measureText(tc(0)).width + 28;
  const steps = [1 / f, 2 / f, 5 / f, 10 / f, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 18000, 36000];
  let major = steps[steps.length - 1];
  for (const s of steps) if (s * pps >= need) { major = s; break; }
  let div = 1;
  for (const d of [10, 5, 4, 2]) {
    const s = major / d, frames = s * f;
    if (s * pps >= 6 && Math.abs(frames - Math.round(frames)) < 1e-6) { div = d; break; }
  }
  const minor = major / div;
  const first = Math.max(0, Math.floor(view.scrollX / pps / minor)), last = Math.ceil((view.scrollX + w) / pps / minor);
  for (let i = first; i <= last; i++) {
    const x = snapPx(i * minor * pps - view.scrollX);
    if (i % div === 0) {
      g.fillStyle = C.tick; g.fillRect(x, 20, hair, H - 20);
      g.fillStyle = C.label; g.fillText(tc(i * minor), x + 4, 27);
    } else {
      const len = i % div === div / 2 ? 11 : 6;        // the half-way tick stands a little taller
      g.fillStyle = C.tick; g.fillRect(x, H - len, hair, len);
    }
  }

  // Markers: small flags along the top.
  const moving = drag && drag.type === 'marker' ? drag : null;
  for (const mk of state.project.markers || []) {
    const t = moving && moving.id === mk.id ? moving.t : mk.t;
    const x = snapPx(xOf(t));
    if (x < -8 || x > w + 8) continue;
    g.fillStyle = mk.color && mk.color !== 'green' && labelColour(mk.color) ? mk.color : C.marker;
    g.beginPath(); g.moveTo(x - 5, 2); g.lineTo(x + 5, 2); g.lineTo(x + 5, 10); g.lineTo(x, 16); g.lineTo(x - 5, 10); g.closePath(); g.fill();
    g.fillRect(x, 16, hair, H - 16);
  }
  g.fillStyle = C.rulerLine;
  g.fillRect(0, H - hair, w, hair);
}

// =====================================================================================================
// chrome: playhead and lines, bars, tools, timecode, track headers, settings
// =====================================================================================================
function placeLine(el, t) {
  const x = t == null ? -1 : snapPx(xOf(t));
  const show = x >= 0 && x <= view.w;
  if (el.hidden === show) el.hidden = !show;
  if (show) el.style.transform = `translateX(${x}px)`;
}
function placeLines() {
  placeLine(playheadEl, state.playhead);
  placeLine(snapEl, overlay.snap);
  placeLine(razorEl, overlay.razor);
  headsInner.style.transform = `translateY(${-view.scrollY}px)`;
}
function setSnapLine(t) { if (overlay.snap !== t) { overlay.snap = t; invalidate(CHROME); } }
function setRazor(t) { if (overlay.razor !== t) { overlay.razor = t; invalidate(CHROME); } }

// The timecode read-out and the playhead line. Moving one element is all a playhead step costs:
// no canvas is repainted.
let lastTc = '';
function paintPlayhead() {
  const text = tc(state.playhead);
  if (text !== lastTc) { lastTc = text; tcBtn.textContent = text; }
  if (view.w) placeLine(playheadEl, state.playhead);
}
// The playhead moved: keep it in view. While playing the view flips a page at a time; when it is moved
// by hand (keys, a typed time) the view shifts just enough. A view scrolled elsewhere is left alone
// until then, and during a drag the drag decides.
function onPlayhead() {
  if (!state.project || !root) return;
  if (view.w && !drag) {
    const x = xOf(state.playhead);
    if (!state.playing) revealPlayhead();
    else if (x > view.w - 1 || x < 0) setScroll(state.playhead * state.pps - (x < 0 ? 60 : 0), view.scrollY);
  }
  paintPlayhead();
}

function onProject() {
  if (!root) return;
  const t0 = performance.now();
  ix.stale = true;
  // Undo, redo and loading swap the project for a new object: a drag holding the old clips cannot go on.
  if (drag && drag.project && drag.project !== state.project) cancelDrag();
  hover = null;
  syncHeads();
  paintPlayhead();
  invalidate(ALL);
  stats.event = performance.now() - t0;
}

// ---------- zoom bar and vertical bar ----------
// The part of the sequence the bar stands for: at least what there is, and at least what is in view.
const barExtent = () => (drag && drag.barExtent) || Math.max(contentEnd(), (view.scrollX + view.w) / state.pps);
function syncBars() {
  const ext = barExtent(), W = view.barW, pps = state.pps;
  let l = (view.scrollX / pps / ext) * W, r = ((view.scrollX + view.w) / pps / ext) * W;
  const min = 2 * HANDLE + 6;
  if (r - l < min) { const mid = clamp((l + r) / 2, min / 2, Math.max(min / 2, W - min / 2)); l = mid - min / 2; r = mid + min / 2; }
  thumbEl.style.transform = `translateX(${l.toFixed(1)}px)`;
  thumbEl.style.width = `${(r - l).toFixed(1)}px`;
  thumbEl.setAttribute('aria-valuenow', String(Math.round((view.scrollX / pps / ext) * 100)));
  const over = ix.height > view.h + 1;
  if (vbarEl.hidden === over) vbarEl.hidden = !over;
  if (over) {
    vthumbEl.style.height = `${Math.max(16, (view.h / ix.height) * view.h).toFixed(1)}px`;
    vthumbEl.style.transform = `translateY(${((view.scrollY / ix.height) * view.h).toFixed(1)}px)`;
  }
}
function onBarDown(e) {
  if (e.button !== 0 || drag || !state.project) return;
  e.preventDefault();
  const ext = barExtent(), W = view.barW;
  const v0 = view.scrollX / state.pps, v1 = (view.scrollX + view.w) / state.pps;
  if (!e.target.closest('.tlx-zoom-thumb')) {
    // A press beside the thumb pages that way.
    const x = e.clientX - barEl.getBoundingClientRect().left;
    setScroll(view.scrollX + (x < (v0 / ext) * W ? -0.9 : 0.9) * view.w, view.scrollY);
    return;
  }
  const handle = e.target.closest('[data-handle]');
  const side = handle ? handle.dataset.handle : null;
  const minSpan = view.w / maxPps();
  beginDrag(e, {
    type: 'bar', started: true, barExtent: ext,
    move(ev) {
      const dt = ((ev.clientX - e.clientX) / W) * ext;
      if (!side) setScroll(clamp(v0 + dt, 0, Math.max(0, ext - (v1 - v0))) * state.pps, view.scrollY);
      else if (side === 'r') zoomToRange(v0, Math.max(v0 + minSpan, v1 + dt));
      else zoomToRange(clamp(v0 + dt, 0, v1 - minSpan), v1);
    },
  });
}
function onBarKey(e) {
  const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
  if (step) setScroll(view.scrollX + step * view.w * 0.2, view.scrollY);
  else if (e.key === '+' || e.key === '=') zoomBy(1.4);
  else if (e.key === '-') zoomBy(1 / 1.4);
  else if (e.key === 'Home') setScroll(0, view.scrollY);
  else return;
  e.preventDefault(); e.stopPropagation();
}
function onVbarDown(e) {
  if (e.button !== 0 || drag) return;
  e.preventDefault();
  const y0 = view.scrollY;
  beginDrag(e, { type: 'vbar', started: true, move(ev) { setScroll(view.scrollX, y0 + ((ev.clientY - e.clientY) / view.h) * ix.height); } });
}

// ---------- tools and toggles ----------
function paintTools() {
  if (!root) return;
  for (const [id, b] of toolBtns) b.setAttribute('aria-checked', String(state.tool === id));
  snapBtn.setAttribute('aria-pressed', String(!!state.snap));
  linkBtn.setAttribute('aria-pressed', String(!!state.linked));
  setHover(null);
  setRazor(null);
  setCursor(idleCursor());
}
function idleCursor() {
  const t = state.tool;
  return t === 'razor' ? CUR.razor : t === 'hand' ? 'grab' : t === 'zoom' ? 'zoom-in' : t === 'trackfwd' ? CUR.trackfwd : 'default';
}
let cursorNow = '';
function setCursor(cur) {
  if (cur !== cursorNow) { cursorNow = cur; lanesCv.style.cursor = cur; }
}

// ---------- timecode ----------
// Reads what was typed the way editors type it: 00:00:10:00, 10:00, 1000 (pairs from the right, the
// last pair being frames), 12f for frames, 12.5s for seconds, and + or - in front to move from here.
function parseTime(textIn, now) {
  let s = String(textIn).trim().toLowerCase();
  if (!s) return null;
  const rel = s[0] === '+' ? 1 : s[0] === '-' ? -1 : 0;
  if (rel) s = s.slice(1).trim();
  const f = fps();
  let t;
  if (/^\d+(\.\d+)?s$/.test(s)) t = parseFloat(s);
  else if (/^\d+f$/.test(s)) t = parseInt(s, 10) / f;
  else if (/^[\d:;.,]+$/.test(s)) {
    let parts = s.split(/[:;.,]/).map((p) => (p === '' ? 0 : parseInt(p, 10)));
    if (parts.length === 1 && s.length > 2) { parts = []; for (let end = s.length; end > 0; end -= 2) parts.unshift(parseInt(s.slice(Math.max(0, end - 2), end), 10)); }
    if (parts.length > 4) return null;
    const [ff, ss = 0, mm = 0, hh = 0] = parts.reverse();
    t = (ff + (ss + mm * 60 + hh * 3600) * f) / f;
  } else return null;
  return Math.max(0, q(rel ? now + rel * t : t));
}
function editTimecode() {
  if (!state.project) return;
  const input = h('input', { class: 'tlx-tc-input', id: 'tlx-tc-input', type: 'text', value: tc(state.playhead), spellcheck: false, autocomplete: 'off', 'aria-label': 'Go to time' });
  let open = true;
  const close = (apply) => {
    if (!open) return;
    open = false;                              // removing a focused field fires blur, which lands here again
    const typed = input.value;
    input.remove();
    tcBtn.hidden = false;
    if (!apply) return;
    const t = parseTime(typed, state.playhead);
    if (t != null) { pause(); seek(t); revealPlayhead(); }
    tcBtn.focus();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();                       // typing a time must not run editing shortcuts
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    e.preventDefault();                        // or Enter would go on to press the button that takes the focus back
    close(e.key === 'Enter');
  });
  input.addEventListener('blur', () => close(false));
  tcBtn.hidden = true;
  tcBtn.after(input);
  input.focus(); input.select();
}

// ---------- track headers ----------
const trackNumber = (t) => (/(\d+)$/.exec(t.id) || [])[1] || '';
const displayName = (t) => (t.name && t.name !== t.id ? t.name : `${t.kind === 'video' ? 'Video' : 'Audio'} ${trackNumber(t)}`.trim());
function syncHeads() {
  if (!state.project || !root) return;
  const sig = JSON.stringify([state.project.tracks, state.targets]);
  if (sig === headSig) return;
  headSig = sig;
  const active = headsEl.contains(document.activeElement) ? document.activeElement : null;
  const refocus = active && active.closest('.tlx-head') ? [active.closest('.tlx-head').dataset.track, active.dataset.act] : null;
  headsInner.textContent = '';
  const tracks = state.project.tracks;
  tracks.forEach((t, i) => {
    const video = t.kind === 'video';
    const targeted = state.targets && state.targets[video ? 'v' : 'a'] === t.id;
    const btn = (act, pressed, title, content, cls) => h('button', {
      type: 'button', class: 'tlx-hbtn' + (cls ? ' ' + cls : ''), 'data-act': act, title, 'aria-label': title, 'aria-pressed': String(!!pressed),
      [content[0] === '<' ? 'html' : 'text']: content,
    });
    headsInner.append(h('div', { class: `tlx-head ${t.kind}${t.locked ? ' locked' : ''}${i && tracks[i - 1].kind !== t.kind ? ' tlx-head-split' : ''}`, 'data-track': t.id },
      btn('locked', t.locked, t.locked ? `Unlock ${t.id}` : `Lock ${t.id}`, t.locked ? ICON.lock : ICON.unlock),
      btn('target', targeted, targeted ? `${t.id} receives inserted and pasted clips` : `Send inserted and pasted clips to ${t.id}`, t.id.slice(0, 3), 'tlx-target'),
      video
        ? btn('hidden', t.hidden, t.hidden ? `Show ${t.id}` : `Hide ${t.id}`, t.hidden ? ICON.eyeOff : ICON.eye)
        : [btn('muted', t.muted, t.muted ? `Unmute ${t.id}` : `Mute ${t.id}`, 'M', 'tlx-letter tlx-mute'), btn('solo', t.solo, t.solo ? `Stop soloing ${t.id}` : `Solo ${t.id}`, 'S', 'tlx-letter tlx-solo')],
      h('span', { class: 'tlx-name', 'data-act': 'name', tabIndex: 0, title: 'Double-click to rename', text: displayName(t) })));
  });
  if (refocus) headsInner.querySelector(`.tlx-head[data-track="${CSS.escape(refocus[0])}"] [data-act="${refocus[1]}"]`)?.focus();
}
function onHeadClick(e) {
  const b = e.target.closest('button[data-act]');
  if (!b || !state.project) return;
  const t = state.project.tracks.find((x) => x.id === b.closest('.tlx-head').dataset.track);
  if (!t) return;
  const act = b.dataset.act;
  if (act === 'target') {
    state.targets = { ...(state.targets || {}), [t.kind === 'video' ? 'v' : 'a']: t.id };
    emit('targets');
    return;
  }
  t[act] = !t[act];
  if (t.locked) for (const c of index().rowById.get(t.id).list) state.sel.delete(c.id);
  commit();
  emit('selection');
}
function renameTrack(nameEl) {
  const t = state.project.tracks.find((x) => x.id === nameEl.closest('.tlx-head').dataset.track);
  if (!t) return;
  const input = h('input', { class: 'tlx-name-input', type: 'text', value: t.name, maxLength: 24, spellcheck: false, 'aria-label': `Name of track ${t.id}` });
  let open = true;
  const close = (apply) => {
    if (!open) return;
    open = false;
    const name = input.value.trim() || t.id;
    input.replaceWith(nameEl);
    if (apply && name !== t.name) { t.name = name; commit(); }
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    e.preventDefault();
    close(e.key === 'Enter');
  });
  input.addEventListener('blur', () => close(true));
  nameEl.replaceWith(input);
  input.focus(); input.select();
}

// ---------- display settings menu ----------
function toggleSettings() {
  if (menuEl) { closeSettings(); return; }
  const item = (id, label, checked, role, run) => h('button', {
    type: 'button', class: 'tlx-menu-item', id, role, 'aria-checked': String(checked), onclick: () => { run(); closeSettings(true); },
  }, h('span', { class: 'tlx-menu-check', text: checked ? '✓' : '' }), label);
  const show = (key) => () => { prefs[key] = !prefs[key]; savePrefs(); invalidate(LANES); };
  menuEl = h('div', { class: 'tlx-menu', id: 'tlx-settings-menu', role: 'menu', 'aria-label': 'Timeline display settings' },
    item('tlx-set-thumbs', 'Show video thumbnails', prefs.thumbs, 'menuitemcheckbox', show('thumbs')),
    item('tlx-set-waves', 'Show audio waveforms', prefs.waves, 'menuitemcheckbox', show('waves')),
    h('hr'),
    ...[['S', 'Small tracks'], ['M', 'Medium tracks'], ['L', 'Large tracks']].map(([size, label]) =>
      item('tlx-set-height-' + size, label, prefs.heights === size, 'menuitemradio', () => setTrackHeights(size))));
  menuEl.addEventListener('keydown', (e) => {
    const items = [...menuEl.querySelectorAll('button')], at = items.indexOf(document.activeElement);
    if (e.key === 'Escape') closeSettings(true);
    else if (e.key === 'ArrowDown') items[(at + 1) % items.length].focus();
    else if (e.key === 'ArrowUp') items[(at + items.length - 1) % items.length].focus();
    else return;
    e.preventDefault(); e.stopPropagation();
  });
  root.append(menuEl);
  menuEl.querySelector('button').focus();
  document.addEventListener('pointerdown', settingsOutside, true);
}
function settingsOutside(e) {
  if (menuEl && !menuEl.contains(e.target) && !e.target.closest('#tlx-settings')) closeSettings();
}
function closeSettings(refocus) {
  if (!menuEl) return;
  menuEl.remove(); menuEl = null;
  document.removeEventListener('pointerdown', settingsOutside, true);
  if (refocus) root.querySelector('#tlx-settings').focus();
}

// =====================================================================================================
// snapping and hit testing
// =====================================================================================================
// Returns snap(t) -> { at, d } for the nearest snap point within reach of t, or null.
// Snap points: clip edges (except the clips being dragged), the playhead, markers, In and Out, and 0.
function snapper(exclude, withPlayhead = true) {
  const p = state.project;
  const pts = [0];
  if (withPlayhead) pts.push(q(state.playhead));
  for (const c of p.clips) if (!exclude || !exclude.has(c.id)) pts.push(c.start, c.start + c.dur);
  for (const m of p.markers || []) pts.push(m.t);
  if (p.marks) { if (p.marks.in != null) pts.push(p.marks.in); if (p.marks.out != null) pts.push(p.marks.out); }
  const arr = Float64Array.from(pts).sort();
  return (t) => {
    let lo = 0, hi = arr.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < t) lo = mid + 1; else hi = mid; }
    const after = arr[lo], before = lo > 0 ? arr[lo - 1] : after;
    const at = Math.abs(after - t) <= Math.abs(before - t) ? after : before;
    return Math.abs(at - t) <= SNAP_PX / state.pps ? { at, d: at - t } : null;
  };
}
// The snapper for "nothing is being dragged" is asked on every razor move: keep it until something changes.
let idleSnap = null, idleSnapKey = '';
function idleSnapper() {
  const key = `${state.rev}|${state.playhead}`;
  if (key !== idleSnapKey || ix.stale) { idleSnapKey = key; idleSnap = snapper(null); }
  return idleSnap;
}

const pt = (e) => ({ clientX: e.clientX, clientY: e.clientY, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey });
const timeAt = (e) => tOf(e.clientX - laneBox().left);
function rowAtY(y) {
  const cy = y + view.scrollY;
  for (const row of ix.rows) if (cy >= row.y && cy < row.y + row.h) return row;
  return null;
}
// The track row nearest to a pointer height, for drags that may leave the lanes.
function rowNearY(y) {
  const cy = y + view.scrollY;
  let best = ix.rows[0];
  for (const row of ix.rows) if (cy >= row.y) best = row;
  return best;
}

// What is under the pointer: the row, the time, the clip (when inside one) and the clip edge within
// reach (inside the clip or just outside it).
function hitTest(e) {
  index();
  const b = laneBox();
  const x = e.clientX - b.left, y = e.clientY - b.top, t = tOf(x);
  const row = rowAtY(y);
  const hit = { x, y, t, row, clip: null, edge: null };
  if (!row) return hit;
  const list = row.list, i = lastStartAt(list, t);
  const c = i >= 0 ? list[i] : null, next = list[i + 1];
  if (c && c.start + c.dur > t) {
    hit.clip = c;
    const reach = Math.min(EDGE_PX, (c.dur * state.pps) / 3);
    if (x - xOf(c.start) < reach) hit.edge = { clip: c, side: 'l' };
    else if (xOf(c.start + c.dur) - x < reach) hit.edge = { clip: c, side: 'r' };
  } else if (c && x - xOf(c.start + c.dur) <= NEAR_PX) hit.edge = { clip: c, side: 'r' };
  else if (next && xOf(next.start) - x <= NEAR_PX) hit.edge = { clip: next, side: 'l' };
  return hit;
}
// The two clips that meet at this edge, or null when the edge borders a gap.
function cutAt(clip, side) {
  const list = rowOf(clip).list, i = lastStartAt(list, clip.start);
  const other = side === 'l' ? list[i - 1] : list[i + 1];
  if (!other || list[i] !== clip) return null;
  const left = side === 'l' ? other : clip, right = side === 'l' ? clip : other;
  return Math.abs(clipEnd(left) - right.start) < EPS ? { left, right } : null;
}
// The empty stretch on a track at time t that could be closed, or null.
function findGap(row, t) {
  if (!row || row.track.locked || t < 0) return null;
  const list = row.list, i = lastStartAt(list, t);
  const prev = i >= 0 ? list[i] : null, next = list[i + 1];
  if ((prev && clipEnd(prev) > t + EPS) || !next) return null;
  const start = prev ? clipEnd(prev) : 0;
  return next.start - start > EPS ? { trackId: row.track.id, start, end: next.start } : null;
}

export function setSelection(ids) {
  state.sel = new Set(ids);
  state.gapSel = null;
  emit('selection');
}
function pruneSelection() {
  index();
  for (const id of [...state.sel]) if (!ix.byId.has(id)) state.sel.delete(id);
}

function setHover(next) {
  const same = (!next && !hover) || (next && hover && next.clip === hover.clip && next.side === hover.side && next.mode === hover.mode);
  if (same) return;
  hover = next;
  invalidate(LANES);
}

// =====================================================================================================
// pointer: one gesture at a time
// =====================================================================================================
// A gesture is { type, move(ev), end(ev)?, cancel()?, started, preview?, brackets?, autoscroll? }.
function beginDrag(e, d) {
  drag = d;
  d.pointerId = e.pointerId;
  d.project = state.project;
  d.last = pt(e);
  d.rootBox = root.getBoundingClientRect();
  try { e.currentTarget.setPointerCapture(e.pointerId); d.captured = e.currentTarget; } catch { /* synthetic pointer */ }
  window.addEventListener('keydown', onDragKey, true);
  window.addEventListener('keyup', onDragKey, true);
  if (d.autoscroll) requestAnimationFrame(autoScroll);
}
function finishDrag() {
  const d = drag;
  drag = null;
  window.removeEventListener('keydown', onDragKey, true);
  window.removeEventListener('keyup', onDragKey, true);
  try { d.captured?.releasePointerCapture(d.pointerId); } catch { /* already released */ }
  setSnapLine(null);
  tipEl.hidden = true;
  marqueeEl.hidden = true;
  setCursor(idleCursor());
  invalidate(ALL);
  return d;
}
function endDrag(ev) {
  const d = finishDrag();
  if (d.end) d.end(ev);
}
export function cancelDrag() {
  if (!drag) return false;
  const d = finishDrag();
  if (d.cancel) d.cancel();
  return true;
}
// Modifier keys change what a drag will do (insert, ripple): show it without waiting for the pointer to move.
function onDragKey(e) {
  if (!drag || !['Control', 'Meta', 'Alt', 'Shift'].includes(e.key)) return;
  drag.last = { ...drag.last, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey };
  if (drag.started) drag.move(drag.last);
}
function autoScroll() {
  if (!drag || !drag.autoscroll) return;
  if (drag.started) {
    const b = laneBox(), e = drag.last;
    let vx = 0, vy = 0;
    if (e.clientX > b.right - 28) vx = Math.min(40, (e.clientX - (b.right - 28)) * 0.6 + 4);
    else if (e.clientX < b.left + 20) vx = -Math.min(40, (b.left + 20 - e.clientX) * 0.6 + 4);
    if (drag.autoscroll === 'both') {
      if (e.clientY > b.bottom - 8) vy = 8; else if (e.clientY < b.top + 8) vy = -8;
    }
    if ((vx || vy) && setScroll(view.scrollX + vx, view.scrollY + vy)) drag.move(e);
  }
  requestAnimationFrame(autoScroll);
}
function showTip(ev, text) {
  const r = drag.rootBox;
  tipEl.hidden = false;
  tipEl.textContent = text;
  tipEl.style.left = clamp(ev.clientX - r.left + 14, 4, Math.max(4, r.width - 250)) + 'px';
  tipEl.style.top = Math.max(4, ev.clientY - r.top - 30) + 'px';
}
const signed = (dt) => (dt < -EPS ? '-' : '+') + tc(Math.abs(dt));
function blurActive() {
  const a = document.activeElement;
  if (a && a !== document.body && a.blur) a.blur();
}

// ---------- lanes: press ----------
function onLanesDown(e) {
  if (!state.project || drag) return;
  if (e.button === 1) { e.preventDefault(); startHand(e); return; }
  if (e.button !== 0) return;
  e.preventDefault();
  if (hooks.closeMenus) hooks.closeMenus();
  blurActive();
  box = null;
  const hit = hitTest(e);
  const edge = hit.edge && !isLocked(hit.edge.clip) ? hit.edge : null;
  const clip = hit.clip && !isLocked(hit.clip) ? hit.clip : null;
  switch (state.tool) {
    case 'hand': startHand(e); break;
    case 'zoom': startZoomDrag(e); break;
    case 'razor': razorClick(e, hit); break;
    case 'trackfwd': trackSelect(e, hit); break;
    case 'slip': if (clip) startSlip(e, clip); else startMarquee(e, hit); break;
    case 'slide': if (clip) startSlide(e, clip); else startMarquee(e, hit); break;
    case 'ripple': if (edge) startTrim(e, edge.clip, edge.side, true); else pressClip(e, hit, false); break;
    case 'roll': {
      const cut = edge && cutAt(edge.clip, edge.side);
      if (cut && !isLocked(cut.left) && !isLocked(cut.right)) startRoll(e, cut);
      else if (edge) startTrim(e, edge.clip, edge.side, false);
      else pressClip(e, hit, false);
      break;
    }
    default:
      if (edge) startTrim(e, edge.clip, edge.side, e.ctrlKey || e.metaKey);
      else pressClip(e, hit, true);
  }
}

// A press on a clip body or on empty lane with a selecting tool.
function pressClip(e, hit, canMove) {
  const clip = hit.clip;
  if (!clip) { startMarquee(e, hit); return; }
  if (isLocked(clip)) return;
  const ids = linkedIds(clip, e.altKey);
  const wasSelected = state.sel.has(clip.id);
  if (e.shiftKey || e.ctrlKey || e.metaKey) {
    for (const id of ids) { if (wasSelected) state.sel.delete(id); else state.sel.add(id); }
    state.gapSel = null;
    emit('selection');
    return;
  }
  if (!wasSelected) setSelection(ids);
  if (canMove) startMove(e, clip, { wasSelected });
}

// ---------- move ----------
function startMove(e, clip, opts) {
  const tracks = state.project.tracks;
  const moving = [...state.sel].map((id) => ix.byId.get(id)).filter((c) => c && !isLocked(c));
  if (!moving.includes(clip)) return;
  const grabKind = rowOf(clip).track.kind;
  const rowIndex = (c) => rowOf(c).index;
  // Only clips of the grabbed kind change track; a linked sound clip keeps its own track.
  const sameKind = moving.filter((c) => rowOf(c).track.kind === grabKind);
  const kindRows = tracks.map((t, i) => (t.kind === grabKind ? i : -1)).filter((i) => i >= 0);
  const minRow = Math.min(...sameKind.map(rowIndex)), maxRow = Math.max(...sameKind.map(rowIndex));
  const minStart = Math.min(...moving.map((c) => c.start));
  const snap = snapper(new Set(moving.map((c) => c.id)));
  // Every edge of a small selection snaps; a large one snaps by the grabbed clip and its outer ends.
  const edges = moving.length <= 60
    ? moving.flatMap((c) => [c.start, clipEnd(c)])
    : [clip.start, clipEnd(clip), minStart, Math.max(...moving.map(clipEnd))];
  const t0 = timeAt(e), grabRow = rowIndex(clip);
  const copy = e.altKey && opts.wasSelected;
  const trackFor = (c, dRow) => (rowOf(c).track.kind === grabKind ? tracks[rowIndex(c) + dRow].id : c.trackId);

  const d = {
    type: 'move', started: false, autoscroll: 'both', copy, preview: null, dt: 0, dRow: 0, insert: false, insertAt: null,
    move(ev) {
      if (!d.started) {
        if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < DRAG_PX) return;
        d.started = true;
      }
      let dt = Math.max(timeAt(ev) - t0, -minStart);
      let snapAt = null;
      if (state.snap) {
        let best = null;
        for (const edge of edges) { const s = snap(edge + dt); if (s && (!best || Math.abs(s.d) < Math.abs(best.d))) best = s; }
        if (best) { dt += best.d; snapAt = best.at; }
      }
      dt = Math.max(q(clip.start + dt) - clip.start, -minStart);
      let dRow = clamp(rowNearY(ev.clientY - laneBox().top).index - grabRow, kindRows[0] - minRow, kindRows[kindRows.length - 1] - maxRow);
      if (dRow && sameKind.some((c) => tracks[rowIndex(c) + dRow].locked)) dRow = 0;
      d.dt = dt; d.dRow = dRow;
      d.insert = ev.ctrlKey || ev.metaKey;
      d.preview = new Map(moving.map((c) => [c.id, { start: c.start + dt, in: c.in, dur: c.dur, trackId: trackFor(c, dRow) }]));
      d.insertAt = d.insert ? minStart + dt : null;
      setSnapLine(snapAt);
      showTip(ev, `${d.insert ? 'Insert  ' : copy ? 'Copy  ' : ''}${signed(dt)}`);
      invalidate(LANES);
    },
    end(ev) {
      if (!d.started) {
        // A plain click on one clip of a larger selection narrows the selection to it (with Alt, to it alone).
        if (opts.wasSelected && !opts.keepSelection) setSelection(linkedIds(clip, ev.altKey));
        return;
      }
      if (Math.abs(d.dt) < EPS && d.dRow === 0) return;          // dropped where it was: nothing to do
      const moves = moving.map((c) => ({ id: c.id, start: q(c.start + d.dt), trackId: trackFor(c, d.dRow) }));
      const ids = d.insert ? trims.insertMove(moves, copy) : trims.moveClips(moves, copy);
      state.sel = new Set(ids);
      state.gapSel = null;
      commit();
      emit('selection');
    },
  };
  beginDrag(e, d);
}

// ---------- trim and ripple trim ----------
function startTrim(e, clip, side, ripple) {
  const edgeOf = (c) => (side === 'l' ? c.start : clipEnd(c));
  const edgeT = edgeOf(clip);
  // The linked partner is trimmed too when its edge sits at the same time.
  const clips = [...linkedIds(clip, e.altKey)].map((id) => ix.byId.get(id))
    .filter((c) => !isLocked(c) && (c === clip || Math.abs(edgeOf(c) - edgeT) < EPS));
  const ids = clips.map((c) => c.id);
  setSelection(ids);
  let lo = -Infinity, hi = Infinity;
  if (ripple) [lo, hi] = trims.trimLimitsRipple(ids, side);
  else for (const c of clips) { const [a, b] = ed.trimRange(c, side); lo = Math.max(lo, a); hi = Math.min(hi, b); }
  const snap = snapper(new Set(ids));
  const t0 = timeAt(e);
  const color = ripple ? C.ripple : C.trim;
  setCursor(CUR[(ripple ? 'ripple' : 'trim') + (side === 'l' ? 'L' : 'R')]);

  const d = {
    type: 'trim', started: false, autoscroll: true, preview: null, delta: 0,
    brackets: clips.map((c) => ({ t: edgeT, trackId: c.trackId, side, color })),
    move(ev) {
      if (!d.started) {
        if (Math.abs(ev.clientX - e.clientX) < 3) return;
        d.started = true;
      }
      let dl = timeAt(ev) - t0, snapAt = null;
      if (state.snap) { const s = snap(edgeT + dl); if (s) { dl += s.d; snapAt = s.at; } }
      dl = q(edgeT + dl) - edgeT;
      const held = clamp(dl, lo, hi);
      if (held !== dl) { dl = held; snapAt = null; }
      d.delta = dl;
      d.preview = new Map(clips.map((c) => [c.id, side === 'l'
        ? { start: c.start + dl, in: Math.max(0, c.in + dl), dur: c.dur - dl }
        : { start: c.start, in: c.in, dur: c.dur + dl }]));
      d.brackets = clips.map((c) => ({ t: edgeT + dl, trackId: c.trackId, side, color }));
      setSnapLine(snapAt);
      showTip(ev, `${signed(dl)}   Duration: ${tc(side === 'l' ? clip.dur - dl : clip.dur + dl)}`);
      invalidate(LANES);
    },
    end() {
      if (!d.started || Math.abs(d.delta) < EPS) return;
      if (ripple) trims.rippleTrimEdge(ids, side, d.delta);
      else for (const c of clips) ed.applyTrim(c, side, d.delta);
      commit();
      pruneSelection();
      emit('selection');
    },
  };
  beginDrag(e, d);
}

// ---------- rolling edit ----------
// The clips on each side of the cut, on this track and on the tracks of their linked partners.
function rollSets(cut, single) {
  const T = cut.right.start;
  const L = new Set([cut.left.id]), R = new Set([cut.right.id]);
  if (!single && state.linked) {
    const rows = new Set();
    for (const p of partnersOf(cut.left)) if (Math.abs(clipEnd(p) - T) < EPS) rows.add(rowOf(p));
    for (const p of partnersOf(cut.right)) if (Math.abs(p.start - T) < EPS) rows.add(rowOf(p));
    for (const row of rows) {
      if (row.track.locked) continue;
      const i = lastStartAt(row.list, T + EPS), at = row.list[i], before = at && Math.abs(at.start - T) < EPS ? row.list[i - 1] : at;
      if (at && Math.abs(at.start - T) < EPS) R.add(at.id);
      if (before && Math.abs(clipEnd(before) - T) < EPS) L.add(before.id);
    }
  }
  return { L, R, T };
}
function startRoll(e, cut) {
  const { L, R, T } = rollSets(cut, e.altKey);
  const [lo, hi] = trims.rollLimits(L, R);
  const snap = snapper(new Set([...L, ...R]));
  const t0 = timeAt(e);
  const marks = (t) => [
    ...[...L].map((id) => ({ t, trackId: ix.byId.get(id).trackId, side: 'r', color: C.trim })),
    ...[...R].map((id) => ({ t, trackId: ix.byId.get(id).trackId, side: 'l', color: C.trim })),
  ];
  setCursor(CUR.roll);
  const d = {
    type: 'roll', started: false, autoscroll: true, preview: null, delta: 0, brackets: marks(T),
    move(ev) {
      if (!d.started) {
        if (Math.abs(ev.clientX - e.clientX) < 3) return;
        d.started = true;
      }
      let dl = timeAt(ev) - t0, snapAt = null;
      if (state.snap) { const s = snap(T + dl); if (s) { dl += s.d; snapAt = s.at; } }
      dl = q(T + dl) - T;
      const held = clamp(dl, lo, hi);
      if (held !== dl) { dl = held; snapAt = null; }
      d.delta = dl;
      d.preview = new Map(trims.rollChanges(L, R, dl).map((ch) => [ch.clip.id, ch]));
      d.brackets = marks(T + dl);
      setSnapLine(snapAt);
      showTip(ev, signed(dl));
      invalidate(LANES);
    },
    end() {
      if (!d.started || Math.abs(d.delta) < EPS) return;
      trims.rollEdit(L, R, d.delta);
      commit();
    },
  };
  beginDrag(e, d);
}

// ---------- slip and slide ----------
function startSlip(e, clip) {
  const ids = [...linkedIds(clip, e.altKey)].filter((id) => !isLocked(ix.byId.get(id)));
  setSelection(ids);
  const [lo, hi] = trims.slipLimits(ids);
  const t0 = timeAt(e);
  const d = {
    type: 'slip', started: false, preview: null, delta: 0,
    move(ev) {
      if (!d.started) {
        if (Math.abs(ev.clientX - e.clientX) < 3) return;
        d.started = true;
      }
      // Dragging right pulls the material right: the clip then shows earlier source.
      const raw = -(timeAt(ev) - t0);
      d.delta = clamp(q(clip.in + raw) - clip.in, lo, hi);
      d.preview = new Map(trims.slipChanges(ids, d.delta).map((ch) => [ch.clip.id, ch]));
      showTip(ev, `${signed(-d.delta)}   Source in: ${tc(clip.in + d.delta)}`);
      invalidate(LANES);
    },
    end() {
      if (!d.started || Math.abs(d.delta) < EPS) return;
      trims.slip(ids, d.delta);
      commit();
    },
  };
  beginDrag(e, d);
}
function startSlide(e, clip) {
  const ids = [...linkedIds(clip, e.altKey)].filter((id) => !isLocked(ix.byId.get(id)));
  setSelection(ids);
  const [lo, hi] = trims.slideLimits(ids);
  const snap = snapper(new Set(ids));
  const t0 = timeAt(e);
  const d = {
    type: 'slide', started: false, autoscroll: true, preview: null, delta: 0,
    move(ev) {
      if (!d.started) {
        if (Math.abs(ev.clientX - e.clientX) < 3) return;
        d.started = true;
      }
      let dl = timeAt(ev) - t0, snapAt = null;
      if (state.snap) {
        const a = snap(clip.start + dl), b = snap(clipEnd(clip) + dl);
        const s = a && b ? (Math.abs(a.d) <= Math.abs(b.d) ? a : b) : a || b;
        if (s) { dl += s.d; snapAt = s.at; }
      }
      dl = q(clip.start + dl) - clip.start;
      const held = clamp(dl, lo, hi);
      if (held !== dl) { dl = held; snapAt = null; }
      d.delta = dl;
      d.preview = new Map(trims.slideChanges(ids, dl).map((ch) => [ch.clip.id, ch]));
      setSnapLine(snapAt);
      showTip(ev, signed(dl));
      invalidate(LANES);
    },
    end() {
      if (!d.started || Math.abs(d.delta) < EPS) return;
      trims.slide(ids, d.delta);
      commit();
    },
  };
  beginDrag(e, d);
}

// ---------- marquee and gap selection ----------
function startMarquee(e, hit) {
  const before = { sel: new Set(state.sel), gap: state.gapSel };
  const base = e.shiftKey ? new Set(state.sel) : new Set();
  const t0 = hit.t, y0 = hit.y + view.scrollY;
  const d = {
    type: 'marquee', started: false, autoscroll: 'both',
    move(ev) {
      const b = laneBox();
      const t1 = tOf(ev.clientX - b.left), y1 = ev.clientY - b.top + view.scrollY;
      if (!d.started) {
        if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < DRAG_PX) return;
        d.started = true;
      }
      const tA = Math.min(t0, t1), tB = Math.max(t0, t1), yA = Math.min(y0, y1), yB = Math.max(y0, y1);
      const sel = new Set(base);
      for (const row of ix.rows) {
        if (row.y + row.h < yA || row.y > yB || row.track.locked) continue;
        const list = row.list;
        for (let i = Math.max(0, lastStartAt(list, tA)); i < list.length && list[i].start < tB; i++) if (clipEnd(list[i]) > tA) sel.add(list[i].id);
      }
      state.sel = state.linked ? withPartners(sel) : sel;
      state.gapSel = null;
      const x = clamp(xOf(tA), -2, view.w + 2), x2 = clamp(xOf(tB), -2, view.w + 2);
      const y = clamp(yA - view.scrollY, -2, view.h + 2), y2 = clamp(yB - view.scrollY, -2, view.h + 2);
      marqueeEl.hidden = false;
      marqueeEl.style.cssText = `left:${x}px;top:${RULER_H + y}px;width:${x2 - x}px;height:${y2 - y}px`;
      invalidate(LANES);
    },
    end(ev) {
      if (!d.started) {
        // A click on empty lane clears the selection and picks the gap under it, if there is one.
        if (!ev.shiftKey) state.sel.clear();
        state.gapSel = findGap(hit.row, hit.t);
      }
      emit('selection');
    },
    cancel() { state.sel = before.sel; state.gapSel = before.gap; emit('selection'); },
  };
  beginDrag(e, d);
}

// ---------- razor ----------
function razorTime(t) {
  if (state.snap) { const s = idleSnapper()(t); if (s) t = s.at; }
  return q(Math.max(0, t));
}
function razorClick(e, hit) {
  if (!hit.row) return;
  const t = razorTime(hit.t);
  let ids;
  if (e.shiftKey) ids = ed.clipsAt(t).map((c) => c.id);                 // every track
  else if (hit.clip && !isLocked(hit.clip)) ids = [...linkedIds(hit.clip, e.altKey)];
  else return;
  if (ed.splitAt(ids, t).length) commit();
}

// ---------- track select forward ----------
function trackSelect(e, hit) {
  if (!hit.row) return;
  const ids = trims.selectForward(Math.max(0, hit.t), e.shiftKey ? hit.row.track.id : undefined);
  setSelection(ids);
  if (!ids.length) return;
  const picked = new Set(ids);
  const grab = hit.clip && picked.has(hit.clip.id) ? hit.clip
    : hit.row.list.find((c) => picked.has(c.id)) || ids.map((id) => ix.byId.get(id)).reduce((a, b) => (b.start < a.start ? b : a));
  startMove(e, grab, { keepSelection: true });
}

// ---------- hand and zoom tools ----------
function startHand(e) {
  const x0 = view.scrollX, y0 = view.scrollY;
  setCursor('grabbing');
  beginDrag(e, { type: 'hand', started: true, move(ev) { setScroll(x0 - (ev.clientX - e.clientX), y0 - (ev.clientY - e.clientY)); } });
}
function startZoomDrag(e) {
  const t0 = timeAt(e);
  const d = {
    type: 'zoom', started: false, autoscroll: true,
    move(ev) {
      if (!d.started) {
        if (Math.abs(ev.clientX - e.clientX) < DRAG_PX) return;
        d.started = true;
      }
      const a = clamp(xOf(Math.min(t0, timeAt(ev))), 0, view.w), b = clamp(xOf(Math.max(t0, timeAt(ev))), 0, view.w);
      marqueeEl.hidden = false;
      marqueeEl.style.cssText = `left:${a}px;top:${RULER_H}px;width:${b - a}px;height:${view.h}px`;
    },
    end(ev) {
      const t1 = timeAt(ev);
      if (d.started && Math.abs(t1 - t0) * state.pps > DRAG_PX) zoomToRange(Math.max(0, Math.min(t0, t1)), Math.max(t0, t1));
      else setZoom(state.pps * (ev.altKey ? 0.5 : 2), Math.max(0, t0), e.clientX - laneBox().left);
    },
  };
  beginDrag(e, d);
}

// ---------- lanes: hover, double-click, right-click ----------
function onLanesHover(e) {
  if (drag || !state.project) return;
  const hit = hitTest(e);
  const tool = state.tool;
  let next = null, cur = idleCursor(), razor = null;
  if (tool === 'razor') razor = hit.row ? razorTime(hit.t) : null;
  else if (tool === 'zoom') cur = e.altKey ? 'zoom-out' : 'zoom-in';
  else if (tool === 'slip' || tool === 'slide') cur = hit.clip && !isLocked(hit.clip) ? CUR[tool] : 'default';
  else if (tool !== 'hand' && tool !== 'trackfwd' && hit.edge && !isLocked(hit.edge.clip)) {
    const { clip, side } = hit.edge;
    const cut = tool === 'roll' ? cutAt(clip, side) : null;
    const mode = cut ? 'roll' : tool === 'ripple' || (tool !== 'roll' && (e.ctrlKey || e.metaKey)) ? 'ripple' : 'trim';
    next = { clip, side, mode, cut };
    cur = mode === 'roll' ? CUR.roll : CUR[mode + (side === 'l' ? 'L' : 'R')];
  }
  setHover(next);
  setRazor(razor);
  setCursor(cur);
}
function onLanesDouble(e) {
  if (!state.project) return;
  const hit = hitTest(e);
  if (hit.clip && hooks.openClip) hooks.openClip(hit.clip);
}
function onLanesMenu(e) {
  e.preventDefault();
  if (drag || !state.project) return;
  box = null;
  const hit = hitTest(e);
  if (hit.clip) {
    if (isLocked(hit.clip)) return;
    if (!state.sel.has(hit.clip.id)) setSelection(linkedIds(hit.clip, false));
    if (hooks.clipMenu) hooks.clipMenu(e.clientX, e.clientY, hit.clip);
  } else if (hit.row) {
    const t = Math.max(0, hit.t);
    state.sel.clear();
    state.gapSel = findGap(hit.row, t);
    emit('selection');
    if (hooks.laneMenu) hooks.laneMenu(e.clientX, e.clientY, { trackId: hit.row.track.id, time: q(t), gap: state.gapSel });
  }
}

// ---------- ruler: scrub and markers ----------
function markerAt(e) {
  const b = laneBox();
  const x = e.clientX - b.left, y = e.clientY - (b.top - RULER_H);
  if (y > 18) return null;
  return (state.project.markers || []).find((m) => Math.abs(xOf(m.t) - x) <= 6) || null;
}
function onRulerDown(e) {
  if (e.button !== 0 || drag || !state.project) return;
  e.preventDefault();
  if (hooks.closeMenus) hooks.closeMenus();
  blurActive();
  box = null;
  index();
  const marker = markerAt(e);
  if (marker && e.altKey) { trims.removeMarker(marker.id); commit(); return; }
  if (marker) { startMarkerDrag(e, marker); return; }
  pause();
  const snap = snapper(null, false);
  const d = {
    type: 'scrub', started: true, autoscroll: true,
    move(ev) {
      let t = Math.max(0, timeAt(ev));
      if (ev.shiftKey) { const s = snap(t); if (s) t = s.at; }      // Shift pulls the playhead to cuts and markers
      seek(t);
    },
  };
  beginDrag(e, d);
  d.move(d.last);
}
function startMarkerDrag(e, marker) {
  const snap = snapper(null);
  const d = {
    type: 'marker', started: false, autoscroll: true, id: marker.id, t: marker.t,
    move(ev) {
      if (!d.started) {
        if (Math.abs(ev.clientX - e.clientX) < 3) return;
        d.started = true;
      }
      let t = Math.max(0, timeAt(ev));
      if (state.snap) { const s = snap(t); if (s) t = s.at; }
      d.t = q(t);
      showTip(ev, tc(d.t));
      invalidate(RULER);
    },
    end() {
      if (!d.started || Math.abs(d.t - marker.t) < EPS) return;
      trims.moveMarker(marker.id, d.t);
      commit();
    },
  };
  beginDrag(e, d);
}
function onRulerHover(e) {
  if (drag || !state.project) return;
  const marker = markerAt(e);
  const title = marker ? `${marker.name || 'Marker'} at ${tc(marker.t)}. Drag to move, right-click to remove` : '';
  if (rulerCv.title !== title) rulerCv.title = title;
  rulerCv.style.cursor = marker ? 'pointer' : '';
}
function onRulerMenu(e) {
  e.preventDefault();
  if (drag || !state.project) return;
  box = null;
  const marker = markerAt(e);
  if (marker) { trims.removeMarker(marker.id); commit(); }
}

// =====================================================================================================
// drops from the Project panel, the Source monitor or the desktop
// =====================================================================================================
const dropLength = (m, opts) => (opts && opts.dur ? q(opts.dur) : ed.placedLength(m));
// Where a drop at this screen point would land: { trackId, time } or null.
export function dropPointAt(clientX, clientY, m, opts) {
  if (!state.project || !root || !view.w) return null;
  index();
  box = null;
  const b = laneBox();
  if (clientX < b.left || clientX > b.right || clientY < b.top || clientY > b.bottom) return null;
  const row = rowAtY(clientY - b.top);
  if (!row) return null;
  let t = Math.max(0, tOf(clientX - b.left));
  if (state.snap && m) {
    const snap = idleSnapper(), dur = dropLength(m, opts);
    const a = snap(t), z = snap(t + dur);
    const s = a && z ? (Math.abs(a.d) <= Math.abs(z.d) ? a : z) : a || z;
    if (s) t += s.d;
  }
  return { trackId: row.track.id, time: q(Math.max(0, t)) };
}
// opts = { in, dur } when only part of the file is dropped.
export function binDragOver(clientX, clientY, m, opts) {
  dropTarget = dropPointAt(clientX, clientY, m, opts);
  const before = ghost;
  ghost = null;
  if (dropTarget) {
    const { v, a } = ed.targetTracks(m, dropTarget.trackId);
    ghost = { time: dropTarget.time, dur: dropLength(m, opts), tracks: [v, a].filter((t) => t && !t.locked).map((t) => t.id) };
  }
  if (ghost || before) invalidate(LANES);
  return !!dropTarget;
}
export function binDrop(m, opts) {
  const target = dropTarget;
  binDragEnd();
  if (!target) return false;
  trims.settleTimes();
  const ids = ed.insertMedia(m, target.trackId, target.time, opts || undefined);
  if (!ids.length) return false;
  state.sel = new Set(ids);
  state.gapSel = null;
  commit();
  emit('selection');
  return true;
}
export function binDragEnd() {
  dropTarget = null;
  if (ghost) { ghost = null; invalidate(LANES); }
}

// =====================================================================================================
// read-only hooks for tests
// =====================================================================================================
// The clip's rectangle on screen in client pixels, or null when it is not in view.
export function clipRect(id) {
  if (!state.project || !view.w) return null;
  const c = index().byId.get(id), row = c && rowOf(c);
  if (!row) return null;
  const b = laneBox();
  const left = Math.max(0, xOf(c.start)), right = Math.min(view.w, xOf(clipEnd(c)));
  const top = Math.max(0, row.y - view.scrollY), bottom = Math.min(view.h, row.y + row.h - view.scrollY);
  if (right <= left || bottom <= top) return null;
  return { x: b.left + left, y: b.top + top, width: right - left, height: bottom - top, left: b.left + left, top: b.top + top, right: b.left + right, bottom: b.top + bottom };
}
// The visible part of a track's lane in client pixels, or null.
export function trackRect(trackId) {
  if (!state.project || !view.w) return null;
  const row = index().rowById.get(trackId);
  if (!row) return null;
  const b = laneBox();
  const top = Math.max(0, row.y - view.scrollY), bottom = Math.min(view.h, row.y + row.h - view.scrollY);
  if (bottom <= top) return null;
  return { x: b.left, y: b.top + top, width: view.w, height: bottom - top, left: b.left, top: b.top + top, right: b.left + view.w, bottom: b.top + bottom };
}
export const timeToClientX = (t) => laneBox().left + xOf(t);
// The timeline's own work, in milliseconds, since the last reset: frames painted (index, canvases and
// bars together), the last, longest and mean frame, and the last 'project' event handler.
export function drawStats(reset) {
  const out = { draws: stats.draws, last: stats.last, max: stats.max, mean: stats.draws ? stats.total / stats.draws : 0, event: stats.event, scrollX: view.scrollX, scrollY: view.scrollY, width: view.w, height: view.h };
  if (reset) { stats.draws = 0; stats.last = 0; stats.max = 0; stats.total = 0; }
  return out;
}
