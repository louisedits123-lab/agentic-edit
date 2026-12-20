// Program monitor: the picture at the playhead with handles to move, scale and rotate the selected clip,
// inline text editing, a time bar for the whole sequence and the transport row.
// The pieces both monitors share (icons, buttons, timecode field, time bar) are exported from here;
// source.js builds on them.

import { state, on, emit, commit, revert, EPS, q, fps, tc, clipEnd, clipById, trackById, mediaById, seqDuration } from './store.js';
import { initPlayer, pause, seek, playRate, setViewZoom, getViewZoom, viewScale, drawOffline } from './player.js';
import { layerBox, drawLayer } from './compose.js';
import { layoutText, textBox, addTextClip } from './text.js';
import { setSelection } from './timeline.js';
import { rt } from './media.js';
import * as ed from './edits.js';
import { A } from './actions.js';
import { run, command, keyText, provide } from './commands.js';
import { icons } from './icons.js';
import { h, toast, showMenu, saveFile, safeName, modalOpen } from './ui.js';

// =====================================================================================================
// Shared by both monitors
// =====================================================================================================

const svg = (body) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const BRACE_IN = 'M15.5 4c-2.7 0-4 1.1-4 3.3v1.8c0 1.8-1 2.9-3.2 2.9 2.2 0 3.2 1.1 3.2 2.9v1.8c0 2.2 1.3 3.3 4 3.3';
const BRACE_OUT = 'M8.5 4c2.7 0 4 1.1 4 3.3v1.8c0 1.8 1 2.9 3.2 2.9-2.2 0-3.2 1.1-3.2 2.9v1.8c0 2.2-1.3 3.3-4 3.3';
const DOWN = '<path d="M12 3.5v10"/><path d="m8 9.8 4 4 4-4"/>';
const UP = '<path d="M12 14V4"/><path d="m8 7.7 4-4 4 4"/>';

// Line icons on the same 24-unit grid as icons.js.
export const monIcons = {
  stop: svg('<rect x="6.5" y="6.5" width="11" height="11" rx="1.2" fill="currentColor" stroke="none"/>'),
  marker: svg('<path d="M7 4.5h10V14l-5 5.5L7 14z"/>'),
  markIn: svg(`<path d="${BRACE_IN}"/>`),
  markOut: svg(`<path d="${BRACE_OUT}"/>`),
  gotoIn: svg('<path d="M9 4.5C6.9 4.5 6 5.4 6 7.2v1.9C6 10.7 5.2 11.7 3.5 12c1.7.3 2.5 1.3 2.5 2.9v1.9c0 1.8.9 2.7 3 2.7"/><path d="M20.5 12h-9"/><path d="m14.7 8.8-3.2 3.2 3.2 3.2"/>'),
  gotoOut: svg('<path d="M15 4.5c2.1 0 3 .9 3 2.7v1.9c0 1.6.8 2.6 2.5 2.9-1.7.3-2.5 1.3-2.5 2.9v1.9c0 1.8-.9 2.7-3 2.7"/><path d="M3.5 12h9"/><path d="m9.3 8.8 3.2 3.2-3.2 3.2"/>'),
  lift: svg(`${UP}<path d="M3 19.5h5.5M15.5 19.5H21"/>`),
  extract: svg(`${UP}<path d="M3 19.5h6M15 19.5h6"/><path d="m6.8 17 2.5 2.5L6.8 22M17.2 17l-2.5 2.5 2.5 2.5"/>`),
  insert: svg(`${DOWN}<path d="M3 19.5h6M15 19.5h6"/><path d="m5.5 17-2.5 2.5L5.5 22M18.5 17l2.5 2.5-2.5 2.5"/>`),
  overwrite: svg(`${DOWN}<rect x="3" y="17.5" width="18" height="3.5" rx="1"/>`),
  camera: svg('<path d="M3.5 8.5h3.4L8.6 6h6.8l1.7 2.5h3.4v10h-17z"/><circle cx="12" cy="13.2" r="3"/>'),
  safe: svg('<rect x="3" y="5" width="18" height="14" rx="1.2"/><rect x="6.6" y="8.3" width="10.8" height="7.4" rx="0.4"/>'),
  copies: svg('<path d="M16.5 8V6.5A1.5 1.5 0 0 0 15 5H5a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 5 15h1.5"/><rect x="9.5" y="10.5" width="11" height="8.5" rx="1.5"/>'),
  film: icons.film,
  wave: icons.wave,
  play: icons.play,
  stepBack: icons.prev,
  stepForward: icons.next,
};

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const typingIn = (t) => t instanceof HTMLElement && (t.isContentEditable || ['TEXTAREA', 'SELECT', 'INPUT'].includes(t.tagName));

let tokens = null;
// Colour tokens from app.css, for the bits that are drawn on a canvas.
export function token(name) {
  tokens ||= getComputedStyle(document.documentElement);
  return tokens.getPropertyValue(name).trim();
}

// A transport button. It runs a command and shows that command's shortcut in its title; `fallback` runs
// instead while the command is not registered. `pri` 1 stays longest when the panel gets narrow, 4 goes first.
export function monButton({ id, cmd, icon, label, panel, pri = 1, fallback }) {
  const key = keyText(cmd);
  const b = h('button', {
    id, type: 'button', class: `icon-btn mon-btn mon-pri-${pri}`, html: icon,
    'aria-label': label, title: key ? `${label} (${key})` : label, 'data-cmd': cmd,
  });
  b.addEventListener('click', (e) => {
    if (state.focus !== panel) A.focusPanel(panel);   // a button of this monitor always acts on this monitor
    if (command(cmd)) run(cmd); else if (fallback) fallback();
    if (e.detail) b.blur();                           // a mouse click must not leave the button holding the keys
  });
  return b;
}

// Timecode typed by hand. Digits fill from the right as HH:MM:SS:FF ("1234" is 12 seconds 34 frames),
// "." ":" ";" separate fields ("12." is 12 seconds), a leading + or - moves from `now` by that much.
// Returns seconds, or null when the text is not a timecode.
export function parseTimecode(text, f = fps(), now = 0) {
  let s = String(text).trim();
  const sign = s[0] === '+' ? 1 : s[0] === '-' ? -1 : 0;
  if (sign) s = s.slice(1).trim();
  if (!/^[\d:;.,]+$/.test(s) || !/\d/.test(s)) return null;
  let fields;
  if (/\D/.test(s)) fields = s.split(/\D/);
  else {
    fields = [];
    for (let end = s.length; end > 0; end -= 2) fields.unshift(s.slice(Math.max(0, end - 2), end));
  }
  if (fields.length > 4) return null;
  const n = fields.map(Number);
  while (n.length < 4) n.unshift(0);
  const frames = ((n[0] * 60 + n[1]) * 60 + n[2]) * f + n[3];
  return Math.max(0, sign ? now + (sign * frames) / f : frames / f);
}

// The blue timecode: shows `get()`, click to type a new one (Enter goes, Escape or nonsense restores),
// drag sideways to scrub. `set(t)` receives seconds already clamped to 0..max().
export function timecodeField({ id, label, get, set, max }) {
  const text = document.createTextNode('');
  const btn = h('button', { id, type: 'button', class: 'mon-tc', title: `${label}. Click to type a timecode, drag to scrub`, 'aria-label': label }, text);
  const input = h('input', { id: id + '-input', type: 'text', class: 'mon-tc mon-tc-input', hidden: true, autocomplete: 'off', 'aria-label': label });
  input.spellcheck = false;
  const el = h('span', { class: 'mon-tc-wrap' }, btn, input);
  let shown = null, editing = false;

  const paint = () => {
    const s = tc(get());
    if (s !== shown) { shown = s; text.nodeValue = s; }
  };
  const go = (t) => set(clamp(q(t), 0, max()));
  const open = () => {
    editing = true;
    input.value = shown;
    el.classList.add('editing');   // the button keeps its place, so nothing beside it shifts
    input.hidden = false;
    input.focus();
    input.select();
  };
  const close = (apply) => {
    if (!editing) return;
    editing = false;
    const t = apply && input.value.trim() !== shown ? parseTimecode(input.value, fps(), get()) : null;
    input.hidden = true;
    el.classList.remove('editing');
    if (t != null) go(t);
    paint();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    e.preventDefault(); e.stopPropagation();
    close(e.key === 'Enter');
  });
  input.addEventListener('blur', () => close(true));

  // Press and drag = scrub, one frame per pixel (ten with Shift); press and release = type.
  btn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX, t0 = get();
    let moved = false;
    btn.setPointerCapture(e.pointerId);
    const move = (ev) => {
      if (!moved && Math.abs(ev.clientX - x0) < 4) return;
      moved = true;
      go(t0 + ((ev.clientX - x0) * (ev.shiftKey ? 10 : 1)) / fps());
    };
    const up = (ev) => {
      btn.removeEventListener('pointermove', move);
      btn.removeEventListener('pointerup', up);
      btn.removeEventListener('pointercancel', up);
      if (!moved && ev.type === 'pointerup') open();
    };
    btn.addEventListener('pointermove', move);
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
  });
  btn.addEventListener('click', (e) => { if (!e.detail) open(); });   // keyboard: Enter or Space on the button
  return { el, paint };
}

const TB_PAD = 12;      // inset at both ends of a time bar: room for the playhead cap, and in line with the stage's padding
const MARKER_TOKENS = { green: '--clip-audio', red: '--danger', yellow: '--warn', blue: '--accent', purple: '--clip-image', pink: '--clip-text' };

// A thin ruler for a whole sequence or file: ticks, the In to Out range, markers and the playhead.
// The ruler is a canvas that is only redrawn after paint(); the playhead is its own element moved with a
// transform, so playback costs one style write per frame at most.
//   duration() seconds shown · time() playhead · range() -> { in, out } (null = not set) · markers() -> [{ t, color }]
//   onSeek(t, phase)  phase 'start' | 'move'
//   onRange(which, t, phase)  optional; lets the ends of the range be dragged. phase 'move' | 'end' | 'cancel'
export function timeBar({ id, label, duration, time, range, markers, onSeek, onRange }) {
  const cv = h('canvas', { class: 'mon-tb-canvas' });
  const head = h('div', { class: 'mon-tb-head' });
  const el = h('div', { id, class: 'mon-timebar', title: label, 'aria-label': label }, cv, head);
  const g = cv.getContext('2d');
  let w = 0, hgt = 0, queued = false, headX = null, left = 0, cursor = '';

  const inner = () => Math.max(1, w - 2 * TB_PAD);
  const xOf = (t) => TB_PAD + (clamp(t, 0, duration()) / Math.max(1e-6, duration())) * inner();
  const tOf = (clientX) => (clamp(clientX - left - TB_PAD, 0, inner()) / inner()) * duration();

  function placeHead() {
    const x = duration() > 0 ? Math.round(xOf(time()) * 2) / 2 : -100;
    if (x !== headX) { headX = x; head.style.transform = `translateX(${x}px)`; }
  }
  function draw() {
    queued = false;
    if (w <= 0 || hgt <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(w * dpr), ph = Math.round(hgt * dpr);
    if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hgt);
    const dur = duration();
    if (dur > 0) {
      drawTicks(dur);
      const r = range();
      if (r.in != null || r.out != null) {
        const a = xOf(r.in ?? 0), b = xOf(r.out ?? dur);
        g.globalAlpha = 0.16; g.fillStyle = token('--text');
        g.fillRect(a, 2, Math.max(1, b - a), hgt - 4);
        g.globalAlpha = 0.9;
        if (r.in != null) g.fillRect(Math.round(a), 2, 2, hgt - 4);
        if (r.out != null) g.fillRect(Math.round(b) - 2, 2, 2, hgt - 4);
        g.globalAlpha = 1;
      }
      for (const m of markers ? markers() : []) {
        const x = Math.round(xOf(m.t)) + 0.5;
        g.fillStyle = /^#/.test(m.color || '') ? m.color : token(MARKER_TOKENS[m.color] || MARKER_TOKENS.green);
        g.beginPath();
        g.moveTo(x - 3.5, 1); g.lineTo(x + 3.5, 1); g.lineTo(x + 3.5, 6); g.lineTo(x, 9.5); g.lineTo(x - 3.5, 6);
        g.closePath(); g.fill();
      }
    }
    placeHead();
  }
  function drawTicks(dur) {
    const pps = inner() / dur;
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
    const major = steps.find((s) => s * pps >= 56) || steps[steps.length - 1];
    const minor = [5, 4, 2].map((d) => major / d).find((s) => s * pps >= 6) || major;
    const per = Math.round(major / minor);
    g.fillStyle = token('--muted');
    for (let i = 0; i * minor <= dur + 1e-6; i++) {
      const big = i % per === 0;
      g.globalAlpha = big ? 0.7 : 0.35;
      g.fillRect(Math.round(TB_PAD + i * minor * pps), hgt - (big ? 7 : 4), 1, big ? 7 : 4);
    }
    g.globalAlpha = 1;
  }
  const paint = () => { if (!queued) { queued = true; requestAnimationFrame(draw); } };
  new ResizeObserver((entries) => {
    const r = entries[0].contentRect;
    w = r.width; hgt = r.height;
    paint();
  }).observe(el);

  // Which end of the range is under this point, if its ends can be dragged.
  function edgeAt(clientX) {
    if (!onRange) return null;
    const r = range(), x = clientX - left;
    const dIn = r.in != null ? Math.abs(x - xOf(r.in)) : 99, dOut = r.out != null ? Math.abs(x - xOf(r.out)) : 99;
    return Math.min(dIn, dOut) > 5 ? null : dIn <= dOut ? 'in' : 'out';
  }
  el.addEventListener('pointerenter', () => { left = el.getBoundingClientRect().left; });
  el.addEventListener('pointermove', (e) => {
    if (e.buttons) return;
    const c = edgeAt(e.clientX) ? 'ew-resize' : '';
    if (c !== cursor) { cursor = c; el.style.cursor = c; }
  });
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !(duration() > 0)) return;
    e.preventDefault();
    left = el.getBoundingClientRect().left;
    const edge = edgeAt(e.clientX), x0 = e.clientX;
    let moved = false;
    if (!edge) onSeek(tOf(e.clientX), 'start');
    el.setPointerCapture(e.pointerId);
    const move = (ev) => {
      if (edge && !moved && Math.abs(ev.clientX - x0) < 3) return;
      moved = true;
      if (edge) onRange(edge, tOf(ev.clientX), 'move'); else onSeek(tOf(ev.clientX), 'move');
    };
    const stop = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
    };
    const up = (ev) => {
      stop();
      if (!edge) return;
      // A plain click on an end of the range just moves the playhead there.
      if (moved) onRange(edge, tOf(ev.clientX), 'end'); else onSeek(tOf(ev.clientX), 'start');
    };
    const cancel = () => { stop(); if (edge && moved) onRange(edge, null, 'cancel'); };
    const key = (ev) => {
      if (ev.key !== 'Escape' || !edge) return;
      ev.preventDefault(); ev.stopPropagation();
      cancel();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
  });
  return { el, paint, placeHead };
}

// =====================================================================================================
// Program monitor
// =====================================================================================================

const ZOOMS = [['fit', 'Fit'], ['0.25', '25%'], ['0.5', '50%'], ['0.75', '75%'], ['1', '100%'], ['1.5', '150%'], ['2', '200%']];
const HANDLES = [['nw', 0, 0, 225], ['n', 50, 0, 270], ['ne', 100, 0, 315], ['e', 100, 50, 0], ['se', 100, 100, 45], ['s', 50, 100, 90], ['sw', 0, 100, 135], ['w', 0, 50, 180]];
const RESIZE_CURSORS = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'];
const MIN_SCALE = 0.1, MAX_SCALE = 5;   // the same limits a loaded project is held to
const EDIT_PAD = 4;                     // screen pixels of breathing room left and right of the text being typed

let canvas, stage, overlay, safeEl, readout, bar, playBtn, safeBtn, rateEl;
let stageW = 0, stageH = 0;             // the stage's inner size, from its ResizeObserver (no layout reads)
let seqLen = 0;
let safeOn = false;
let selClips = null;                    // selected clips on video tracks; rebuilt after 'selection' and 'project'
const boxes = [];                       // pool of selection boxes, one per selected clip under the playhead
let drag = null;                        // a move, scale or rotate in progress
let edit = null;                        // inline text editing: { id, ta, isNew, before }
let nudged = false;                     // arrow-key nudges waiting for the key to come up before they commit

export function initProgram(root) {
  canvas = h('canvas', { id: 'monitor-canvas', width: 960, height: 540 });
  safeEl = h('div', { id: 'mon-safe', class: 'mon-safe', hidden: true }, h('i', { class: 'mon-safe-action' }), h('i', { class: 'mon-safe-title' }));
  overlay = h('div', { id: 'mon-overlay', class: 'mon-overlay', 'aria-label': 'Picture' }, safeEl);
  stage = h('div', { id: 'stage', class: 'mon-stage' }, h('div', { class: 'mon-frame' }, canvas, overlay));
  readout = h('div', { class: 'mon-readout', hidden: true });

  bar = timeBar({
    id: 'program-timebar', label: 'Sequence time: click or drag to move the playhead',
    duration: () => seqLen, time: () => state.playhead,
    range: () => state.project.marks || { in: null, out: null },
    markers: () => state.project.markers || [],
    onSeek: (t, phase) => { if (phase === 'start') pause(); seek(t); },
    onRange: dragMark,
  });

  const now = timecodeField({
    id: 'tc-now', label: 'Playhead position', get: () => state.playhead, max: () => seqLen,
    set: (t) => { pause(); seek(t); },
  });
  rateEl = h('span', { id: 'tc-rate', class: 'mon-rate', title: 'Playback speed', 'aria-live': 'off' });
  const zoom = h('select', { id: 'program-zoom', class: 'mon-select mon-pri-2', title: 'Zoom level', 'aria-label': 'Zoom level' },
    ZOOMS.map(([value, text]) => h('option', { value, text })));
  zoom.addEventListener('change', () => {
    // Zoom about the middle of what is on screen: the same spot of the picture stays in the centre.
    const middle = (s) => {
      const c = canvas.getBoundingClientRect(), v = stage.getBoundingClientRect();
      return [(v.left + v.width / 2 - c.left) / s, (v.top + v.height / 2 - c.top) / s];
    };
    const [x, y] = middle(viewScale());
    setViewZoom(zoom.value === 'fit' ? 'fit' : Number(zoom.value));
    const [nx, ny] = middle(viewScale());
    stage.scrollLeft += (x - nx) * viewScale();
    stage.scrollTop += (y - ny) * viewScale();
    zoom.blur();
  });
  const copies = h('button', { id: 'btn-proxies', type: 'button', class: 'mon-toggle mon-pri-3', 'data-cmd': 'view.proxies', hidden: true, html: monIcons.copies },
    h('span', { class: 'mon-toggle-label', text: 'Preview copies' }));
  copies.addEventListener('click', (e) => { run('view.proxies'); if (e.detail) copies.blur(); });
  const dur = h('output', { id: 'tc-dur', class: 'mon-tc mon-tc-dur', title: 'Sequence length' });

  const btn = (id, cmd, icon, label, pri, fallback) => monButton({ id, cmd, icon, label, pri, fallback, panel: 'program' });
  playBtn = btn('btn-play', 'play.toggle', monIcons.play, 'Play / stop', 1);
  playBtn.classList.add('mon-play');
  safeBtn = btn('btn-safe', 'view.safeMargins', monIcons.safe, 'Safe margins', 4, toggleSafeMargins);
  safeBtn.setAttribute('aria-pressed', 'false');
  const group = (...kids) => h('div', { class: 'mon-group' }, kids);
  const controls = h('div', { class: 'mon-controls', id: 'program-controls' },
    h('div', { class: 'mon-left' }, now.el, rateEl, zoom, copies),
    h('div', { class: 'mon-center', role: 'toolbar', 'aria-label': 'Program transport' },
      group(btn('btn-marker', 'marker.add', monIcons.marker, 'Add marker', 3),
        btn('btn-mark-in', 'mark.in', monIcons.markIn, 'Mark in', 2),
        btn('btn-mark-out', 'mark.out', monIcons.markOut, 'Mark out', 2)),
      group(btn('btn-goto-in', 'mark.gotoIn', monIcons.gotoIn, 'Go to in', 3),
        btn('btn-prev', 'play.stepBack', monIcons.stepBack, 'Step back one frame', 1),
        playBtn,
        btn('btn-next', 'play.stepForward', monIcons.stepForward, 'Step forward one frame', 1),
        btn('btn-goto-out', 'mark.gotoOut', monIcons.gotoOut, 'Go to out', 3)),
      group(btn('btn-lift', 'seq.lift', monIcons.lift, 'Lift', 4),
        btn('btn-extract', 'seq.extract', monIcons.extract, 'Extract', 4)),
      group(btn('btn-export-frame', 'program.exportFrame', monIcons.camera, 'Export frame', 4, exportFrame), safeBtn)),
    h('div', { class: 'mon-right' }, dur));

  root.append(h('div', { class: 'mon-view' }, stage, readout), bar.el, controls);

  // Lets the lead register these two as real commands without touching this file.
  provide('view.safeMargins', toggleSafeMargins);
  provide('program.exportFrame', exportFrame);

  const paintCopies = () => {
    copies.hidden = !state.project.media.some((m) => m.proxy);
    copies.setAttribute('aria-pressed', String(state.proxies));
    copies.title = state.proxies
      ? 'Preview copies: playback uses the light copies of your footage. Click to play the original files'
      : 'Preview copies: off, playback uses the original files. Click to play the light copies (smoother)';
  };
  const paintView = () => {
    const z = String(getViewZoom());
    if (zoom.value !== z) zoom.value = ZOOMS.some(([v]) => v === z) ? z : 'fit';
    // The stage only scrolls when the picture really is larger than it; Fit never is.
    const big = z !== 'fit' && (parseFloat(canvas.style.width) > stageW || parseFloat(canvas.style.height) > stageH);
    stage.classList.toggle('mon-scrolls', big);
    paintOverlay();
  };
  const paintPlay = () => {
    playBtn.innerHTML = state.playing ? monIcons.stop : monIcons.play;
    playBtn.setAttribute('aria-label', state.playing ? 'Stop' : 'Play');
    const r = playRate();
    rateEl.textContent = state.playing && r !== 1 ? `${r}x` : '';
  };

  on('project', () => {
    seqLen = seqDuration();
    selClips = null;
    dur.textContent = tc(seqLen);
    now.paint();
    paintCopies();
    bar.paint();
    if (edit && !clipById(edit.id)) dropEditor();
    paintOverlay();
  });
  on('playhead', () => { now.paint(); bar.placeHead(); });
  on('playstate', paintPlay);
  on('media', paintCopies);
  on('tool', () => { paintCopies(); paintTool(); });
  on('selection', () => { selClips = null; paintOverlay(); });
  on('frame', paintOverlay);
  on('live', paintOverlay);
  on('view', paintView);

  new ResizeObserver((entries) => {
    const r = entries[0].contentRect;
    stageW = r.width; stageH = r.height;
  }).observe(stage);

  overlay.addEventListener('pointerdown', onPictureDown);
  overlay.addEventListener('dblclick', onPictureDouble);
  overlay.addEventListener('contextmenu', (e) => {
    if (edit) return;                     // the text field keeps the browser's own menu (paste, spelling)
    e.preventDefault();
    const z = getViewZoom();
    showMenu(e.clientX, e.clientY, [
      { label: (safeOn ? '✓ ' : '') + 'Safe margins', action: toggleSafeMargins },
      { label: 'Export frame', kbd: keyText('program.exportFrame'), action: exportFrame },
      'sep',
      ...ZOOMS.map(([value, text]) => ({ label: (String(z) === value ? '✓ ' : '') + (value === 'fit' ? 'Fit' : `Zoom ${text}`), action: () => { zoom.value = value; zoom.dispatchEvent(new Event('change')); } })),
    ]);
  });
  window.addEventListener('keydown', onNudgeKey, true);
  window.addEventListener('keyup', flushNudge);
  window.addEventListener('blur', flushNudge);
  paintTool();
  paintPlay();
  initPlayer(canvas, stage);
}

// ---------- In and Out on the time bar ----------
function dragMark(which, t, phase) {
  if (phase === 'cancel') { revert(); return; }
  const m = state.project.marks || (state.project.marks = { in: null, out: null });
  const f = 1 / fps();
  let v = q(t);
  if (which === 'in' && m.out != null) v = Math.min(v, m.out - f);
  if (which === 'out' && m.in != null) v = Math.max(v, m.in + f);
  m[which] = Math.max(0, v);
  if (phase === 'end') commit(); else { bar.paint(); emit('live'); }
}

// ---------- safe margins ----------
export const safeMarginsOn = () => safeOn;
export function toggleSafeMargins() {
  safeOn = !safeOn;
  safeEl.hidden = !safeOn;
  safeBtn.setAttribute('aria-pressed', String(safeOn));
  safeBtn.classList.toggle('on', safeOn);
}

// ---------- what is on screen ----------
const shown = (c, t) => c.enabled !== false && t >= c.start - EPS && t < clipEnd(c) - EPS && (c.opacity ?? 1) > 0
  && (c.text ? true : rt.get(c.mediaId)?.status === 'ready');

// Where a clip sits in the frame, in sequence pixels: { cx, cy, w, h, rot }.
function boxOf(c) {
  const { width: W, height: H } = state.project.seq;
  if (c.text) return textBox(c, W, H);
  const m = mediaById(c.mediaId), img = rt.get(c.mediaId)?.img;
  return layerBox(c, (img ? img.width : m && m.width) || W, (img ? img.height : m && m.height) || H, W, H);
}
function inBox(b, x, y, slack = 0) {
  const a = (-b.rot * Math.PI) / 180, dx = x - b.cx, dy = y - b.cy;
  const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
  return Math.abs(lx) <= b.w / 2 + slack && Math.abs(ly) <= b.h / 2 + slack;
}
// The topmost visible clip under a point of the frame at the playhead. Hidden and locked tracks are skipped.
function hitAt(x, y, s) {
  const t = state.playhead;
  for (const tr of state.project.tracks) {
    if (tr.kind !== 'video' || tr.hidden || tr.locked) continue;
    const c = state.project.clips.find((k) => k.trackId === tr.id && shown(k, t));
    if (c && inBox(boxOf(c), x, y, 4 / s)) return c;   // a little slack keeps thin text clickable
  }
  return null;
}
// The clips the handles act on: selected, on a visible unlocked video track, under the playhead.
function targets() {
  if (!selClips) {
    selClips = [];
    for (const id of state.sel) {
      const c = clipById(id);
      if (c && trackById(c.trackId)?.kind === 'video') selClips.push(c);
    }
  }
  const t = state.playhead;
  return selClips.filter((c) => {
    const tr = trackById(c.trackId);
    return tr && !tr.hidden && !tr.locked && shown(c, t);
  });
}

// ---------- overlay ----------
function makeBox() {
  const el = h('div', { class: 'mon-box', hidden: true },
    h('i', { class: 'mon-rot-stem' }),
    h('i', { class: 'mon-handle mon-handle-rot', 'data-handle': 'rot', title: 'Rotate (Shift snaps to 15°)' }),
    HANDLES.map(([name, x, y]) => h('i', { class: 'mon-handle', 'data-handle': name, style: `left:${x}%;top:${y}%` })));
  overlay.append(el);
  return { el, id: null, cx: null, cy: null, w: null, h: null, rot: null };
}
// Called after every monitor redraw, so it only computes numbers and writes a style when one changed.
function paintOverlay() {
  if (!state.project || !overlay) return;
  const s = viewScale();
  const list = edit ? [] : targets();
  for (let i = 0; i < list.length; i++) {
    const b = boxes[i] || (boxes[i] = makeBox());
    const k = boxOf(list[i]);
    const cx = k.cx * s, cy = k.cy * s, w = Math.max(1, k.w * s), hh = Math.max(1, k.h * s);
    if (b.id !== list[i].id) { b.id = list[i].id; b.el.dataset.clip = b.id; b.el.hidden = false; }
    if (b.w !== w || b.h !== hh) { b.w = w; b.h = hh; b.el.style.width = w + 'px'; b.el.style.height = hh + 'px'; }
    if (b.cx !== cx || b.cy !== cy || b.rot !== k.rot) {
      if (b.rot !== k.rot) for (const [name, , , angle] of HANDLES) {
        b.el.querySelector(`[data-handle="${name}"]`).style.cursor = RESIZE_CURSORS[Math.round((((angle + k.rot) % 180) + 180) % 180 / 45) % 4];
      }
      b.cx = cx; b.cy = cy; b.rot = k.rot;
      b.el.style.transform = `translate(${cx}px, ${cy}px) rotate(${k.rot}deg) translate(-50%, -50%)`;
    }
  }
  for (let i = list.length; i < boxes.length; i++) {
    if (boxes[i].id !== null) { boxes[i].id = null; boxes[i].el.hidden = true; }
  }
  if (edit) placeEditor(s);
}
function paintTool() {
  overlay.classList.toggle('mon-tool-select', state.tool === 'select');
  overlay.classList.toggle('mon-tool-type', state.tool === 'type');
}
function showReadout(text) {
  readout.hidden = !text;
  if (text) readout.textContent = text;
}
const fmt = (n) => String(Math.round(n * 10) / 10);

// ---------- pointer on the picture ----------
function framePoint(e) {
  const r = canvas.getBoundingClientRect(), s = viewScale();
  return { x: (e.clientX - r.left) / s, y: (e.clientY - r.top) / s, s, left: r.left, top: r.top };
}
const select = (clip) => setSelection(state.linked ? ed.withPartners([clip.id]) : [clip.id]);

function onPictureDown(e) {
  if (e.button !== 0 || drag || edit) return;
  e.preventDefault();
  const a = document.activeElement;
  if (a && a !== document.body) a.blur();
  const pt = framePoint(e);
  if (state.tool === 'type') { typeAt(pt); return; }
  if (state.tool !== 'select') return;
  const handle = e.target.closest('[data-handle]');
  if (handle) { startHandle(e, pt, handle); return; }

  const hit = hitAt(pt.x, pt.y, pt.s);
  if (e.shiftKey || e.metaKey || e.ctrlKey) {
    if (!hit) return;
    const ids = state.linked ? ed.withPartners([hit.id]) : new Set([hit.id]);
    const sel = new Set(state.sel);
    for (const id of ids) { if (state.sel.has(hit.id)) sel.delete(id); else sel.add(id); }
    setSelection(sel);
    return;
  }
  // Pressing inside the selected clip drags it, even where another clip lies on top; a plain click there
  // picks the clip on top instead.
  const inside = targets().some((c) => inBox(boxOf(c), pt.x, pt.y));
  if (!inside) {
    if (!hit) { if (state.sel.size || state.gapSel) setSelection([]); return; }
    select(hit);
  }
  startMove(e, pt, inside && hit && !state.sel.has(hit.id) ? hit : null);
}

function onPictureDouble(e) {
  if (edit || state.tool !== 'select') return;
  const pt = framePoint(e);
  const hit = hitAt(pt.x, pt.y, pt.s);
  if (hit && hit.text) startEdit(hit, false);
}

function beginDrag(e, d) {
  drag = d;
  d.last = e;
  try { overlay.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
  overlay.addEventListener('pointermove', onDragMove);
  overlay.addEventListener('pointerup', onDragUp);
  overlay.addEventListener('pointercancel', cancelDrag);
  window.addEventListener('keydown', onDragKey, true);
  window.addEventListener('keyup', onDragKey, true);
}
function endDrag() {
  const d = drag;
  drag = null;
  overlay.removeEventListener('pointermove', onDragMove);
  overlay.removeEventListener('pointerup', onDragUp);
  overlay.removeEventListener('pointercancel', cancelDrag);
  window.removeEventListener('keydown', onDragKey, true);
  window.removeEventListener('keyup', onDragKey, true);
  showReadout('');
  return d;
}
function onDragMove(e) {
  const d = drag;
  d.last = e;
  if (!d.started) {
    if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 3) return;
    d.started = true;
  }
  d.apply(e.clientX, e.clientY, e.shiftKey);
  emit('live');
}
function onDragUp() {
  const d = endDrag();
  if (!d.started) { if (d.click) d.click(); return; }
  const changed = d.orig.some((o) => o.c.x !== o.x || o.c.y !== o.y || o.c.scale !== o.scale || o.c.rot !== o.rot);
  if (changed) commit();
}
function cancelDrag() {
  if (endDrag().started) revert();
}
// Escape cancels the drag (and must not also deselect); Shift pressed or released re-applies the constraint.
function onDragKey(e) {
  if (e.key === 'Escape' && e.type === 'keydown') {
    e.preventDefault(); e.stopPropagation();
    cancelDrag();
  } else if (e.key === 'Shift' && drag.started) {
    drag.apply(drag.last.clientX, drag.last.clientY, e.type === 'keydown');
    emit('live');
  }
}
const snapshot = (clips) => clips.map((c) => ({ c, x: c.x || 0, y: c.y || 0, scale: c.scale || 1, rot: c.rot || 0 }));

function startMove(e, pt, clickPick) {
  const orig = snapshot(targets());
  if (!orig.length) return;
  const { width: W, height: H } = state.project.seq;
  beginDrag(e, {
    x0: e.clientX, y0: e.clientY, started: false, orig,
    click: clickPick ? () => select(clickPick) : null,
    apply(cx, cy, shift) {
      let dx = (cx - this.x0) / pt.s, dy = (cy - this.y0) / pt.s;
      if (shift) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }   // Shift keeps the move on one axis
      dx = Math.round(dx); dy = Math.round(dy);
      for (const o of orig) { o.c.x = o.x + dx; o.c.y = o.y + dy; }
      showReadout(`Position ${fmt(W / 2 + orig[0].c.x)}, ${fmt(H / 2 + orig[0].c.y)}`);
    },
  });
}

function startHandle(e, pt, handle) {
  const grabbed = clipById(handle.closest('.mon-box').dataset.clip);
  const orig = snapshot(targets());
  if (!grabbed || !orig.length) return;
  const b = boxOf(grabbed);
  const vx = pt.x - b.cx, vy = pt.y - b.cy, len = Math.hypot(vx, vy);
  if (len < 1e-6) return;
  const at = (cx, cy) => [(cx - pt.left) / pt.s - b.cx, (cy - pt.top) / pt.s - b.cy];
  const d = { x0: e.clientX, y0: e.clientY, started: false, orig };
  if (handle.dataset.handle === 'rot') {
    let lastAngle = Math.atan2(vy, vx), turned = 0;
    d.apply = (cx, cy, shift) => {
      const [px, py] = at(cx, cy);
      const angle = Math.atan2(py, px);
      turned += Math.atan2(Math.sin(angle - lastAngle), Math.cos(angle - lastAngle));   // shortest way round
      lastAngle = angle;
      for (const o of orig) {
        const r = o.rot + (turned * 180) / Math.PI;
        o.c.rot = shift ? Math.round(r / 15) * 15 : Math.round(r * 10) / 10;
      }
      showReadout(`Rotation ${fmt(orig[0].c.rot)}°`);
    };
  } else {
    // Uniform scale about the centre: how far the pointer has gone along the line from the centre to the handle.
    d.apply = (cx, cy) => {
      const [px, py] = at(cx, cy);
      const ratio = Math.max(0, (px * vx + py * vy) / (len * len));
      for (const o of orig) o.c.scale = clamp(Math.round(o.scale * ratio * 1e4) / 1e4, MIN_SCALE, MAX_SCALE);
      showReadout(`Scale ${fmt(orig[0].c.scale * 100)} %`);
    };
  }
  beginDrag(e, d);
}

// ---------- arrow keys nudge the selected clip while the Program monitor has focus ----------
function onNudgeKey(e) {
  if (state.focus !== 'program' || edit || drag || e.altKey || e.metaKey || e.ctrlKey) return;
  const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (!step || typingIn(e.target) || modalOpen()) return;
  const list = targets();
  if (!list.length) return;
  e.preventDefault(); e.stopPropagation();
  const k = e.shiftKey ? 10 : 1;
  for (const c of list) { c.x = (c.x || 0) + step[0] * k; c.y = (c.y || 0) + step[1] * k; }
  nudged = true;
  emit('live');
}
// One undo step per press-and-hold, not one per repeat.
function flushNudge(e) {
  if (!nudged || (e.type === 'keyup' && !e.key.startsWith('Arrow'))) return;
  nudged = false;
  commit();
}

// ---------- text: Type tool and inline editing ----------
function typeAt(pt) {
  const hit = hitAt(pt.x, pt.y, pt.s);
  if (hit && hit.text) {
    if (!state.sel.has(hit.id)) select(hit);
    startEdit(hit, false);
    return;
  }
  pause();
  const clip = addTextClip(pt.x, pt.y, '');
  if (!clip) { toast('No free video track at the playhead. Add a track first.'); return; }
  setSelection([clip.id]);
  // Shown on the timeline right away, but the undo step is recorded when the typing ends, so one undo
  // removes the whole new text and an abandoned empty one leaves no trace.
  emit('project');
  startEdit(clip, true);
}

function startEdit(clip, isNew) {
  pause();
  const ta = h('textarea', {
    id: 'mon-text-edit', class: 'mon-text-edit', rows: 1, autocomplete: 'off', value: clip.text.content,
    'aria-label': 'Text', title: 'Type the text. Enter starts a new line, Escape finishes',
  });
  ta.spellcheck = false;
  edit = { id: clip.id, ta, isNew, before: clip.text.content };
  overlay.classList.add('mon-editing');
  overlay.append(ta);
  ta.addEventListener('input', () => {
    const c = clipById(edit.id);
    if (!c) return;
    c.text.content = ta.value;
    emit('live');
    paintOverlay();
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault(); e.stopPropagation();
    finishEdit();
  });
  ta.addEventListener('blur', finishEdit);
  window.addEventListener('pointerdown', onPressWhileEditing, true);
  paintOverlay();
  ta.focus({ preventScroll: true });
  ta.select();
}

// Keeps the text field exactly over the text on the canvas. The canvas goes on drawing the real text
// (with its stroke and so on); the field only supplies the caret and the selection, so its own letters
// are see-through unless a typewriter reveal is hiding the canvas ones at this moment.
function placeEditor(s) {
  const c = clipById(edit.id);
  if (!c || !c.text) return;
  const { width: W, height: H } = state.project.seq;
  const L = layoutText(c);
  const st = edit.ta.style;
  const font = L.font.replace(/(\d*\.?\d+)px/, (m, n) => `${(n * s).toFixed(3)}px`);
  if (edit.font !== font) { edit.font = font; st.font = font; }
  st.lineHeight = `${L.lh * s}px`;
  st.letterSpacing = `${(L.spacing || 0) * s}px`;
  st.width = `${Math.ceil(L.w * s) + 2 * EDIT_PAD}px`;
  st.height = `${Math.ceil(L.h * s)}px`;
  st.textAlign = c.text.align;
  st.caretColor = c.text.color;
  const hiddenByReveal = c.text.typewriter > 0 && state.playhead - c.start < c.text.typewriter;
  st.color = hiddenByReveal ? c.text.color : 'transparent';
  st.transform = `translate(${(W / 2 + (c.x || 0)) * s}px, ${(H / 2 + (c.y || 0)) * s}px) rotate(${c.rot || 0}deg) translate(-50%, -50%)`;
  edit.ta.scrollLeft = 0; edit.ta.scrollTop = 0;
}

// A press anywhere else ends the typing before that press does its own work (so the text is committed
// first, in every browser). On the picture it only ends the typing; it does not start another text.
function onPressWhileEditing(e) {
  if (e.target === edit.ta) return;       // placing the caret
  if (overlay.contains(e.target)) { e.preventDefault(); e.stopPropagation(); }
  finishEdit();
}
function dropEditor() {
  const { ta } = edit;
  edit = null;
  window.removeEventListener('pointerdown', onPressWhileEditing, true);
  overlay.classList.remove('mon-editing');
  ta.remove();
}
function finishEdit() {
  if (!edit) return;
  const { id, isNew, before } = edit;
  dropEditor();
  const c = clipById(id);
  if (c && !c.text.content.trim()) {
    ed.removeClips([id]);                 // nothing typed: the text clip goes
    state.sel.delete(id);
    commit();
    emit('selection');
  } else if (c && (isNew || c.text.content !== before)) commit();
  paintOverlay();
}

// ---------- export frame ----------
// Draws the frame at time t into `target` at full sequence resolution, with the same layers and the same
// compositor as the monitor. Video frames are read from the best file there is (the original when a
// preview copy has one attached), each through its own short-lived element, so playback is not disturbed.
export async function renderFrameTo(target, t = q(state.playhead)) {
  const { width: W, height: H } = state.project.seq;
  target.width = W; target.height = H;
  const layers = [];
  const opened = [];
  const tracks = state.project.tracks;
  for (let i = tracks.length - 1; i >= 0; i--) {
    const tr = tracks[i];
    if (tr.kind !== 'video' || tr.hidden) continue;
    const c = state.project.clips.find((k) => k.trackId === tr.id && k.enabled !== false && t >= k.start - EPS && t < clipEnd(k) - EPS);
    if (!c) continue;
    if (c.text) { layers.push({ c }); continue; }
    const m = mediaById(c.mediaId), r = rt.get(c.mediaId);
    if (!m || !r || r.status !== 'ready') { layers.push({ c, offline: m ? m.name : 'Missing media' }); continue; }
    if (m.kind === 'image') { layers.push({ c, src: r.img, w: r.img.width, h: r.img.height }); continue; }
    const el = await frameOf(r.full ? r.full.url : r.url, c.in + (t - c.start));
    if (el) { opened.push(el); layers.push({ c, src: el, w: el.videoWidth, h: el.videoHeight }); }
    else layers.push({ c, offline: m.name });
  }
  const g = target.getContext('2d', { alpha: false });
  g.fillStyle = '#000';
  g.fillRect(0, 0, W, H);
  const live = layers.filter((L) => !L.offline);
  if (!live.length && layers.length) drawOffline(g, W, H, layers[0].offline);
  for (const L of live) drawLayer(g, L.c, L, W, H, t - L.c.start);
  for (const el of opened) { el.removeAttribute('src'); el.load(); }
}
// A paused video element showing the frame at `time`, or null if the file would not give one.
function frameOf(url, time) {
  return new Promise((resolve) => {
    const el = document.createElement('video');
    el.muted = true; el.preload = 'auto'; el.playsInline = true;
    const events = ['loadedmetadata', 'seeked', 'loadeddata', 'canplay', 'error'];
    let asked = false;
    const done = (ok) => {
      clearTimeout(timer);
      for (const n of events) el.removeEventListener(n, step);
      if (!ok) { el.removeAttribute('src'); el.load(); }
      resolve(ok ? el : null);
    };
    const step = (e) => {
      if (e.type === 'error') { done(false); return; }
      if (!asked) { asked = true; el.currentTime = Math.max(0, time) + 0.002; return; }   // just inside the frame
      if (!el.seeking && el.readyState >= 2 && el.videoWidth) done(true);
    };
    const timer = setTimeout(() => done(false), 10000);
    for (const n of events) el.addEventListener(n, step);
    el.src = url;
  });
}

let exporting = false;
// Saves the frame under the playhead as a PNG the size of the sequence.
export async function exportFrame() {
  if (exporting || !state.project) return;
  exporting = true;
  pause();
  try {
    const out = document.createElement('canvas');
    await renderFrameTo(out, q(state.playhead));
    const blob = await new Promise((resolve) => out.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('no image');
    const name = `${safeName(state.project.name)} ${tc(state.playhead).replace(/:/g, '.')}.png`;
    const res = await saveFile(name, blob);
    if (res === 'saved') toast(`Frame saved as “${name}”.`);
    else if (res === 'busy') toast('A save is already open. Try again in a moment.');
    else if (res === 'unavailable') toast('Saving files is not available in this view.', { error: true });
  } catch {
    toast('This frame could not be saved.', { error: true });
  } finally {
    exporting = false;
  }
}
