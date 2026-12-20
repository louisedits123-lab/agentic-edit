// Source monitor: preview a file from the Project panel, mark the part you want, then insert it,
// overwrite with it, or drag it onto the timeline.
//
// What is open lives in state.source = { mediaId, in, out, time } (seconds; in and out null = not set).
// A.openInSource() puts a new object there; this module changes in, out and time in place and emits 'source'.

import { state, on, emit, q, fps, tc, mediaById } from './store.js';
import { pause as pauseProgram } from './player.js';
import { rt, playUrl } from './media.js';
import * as ed from './edits.js';
import { binDragOver, binDrop, binDragEnd } from './timeline.js';
import { A } from './actions.js';
import { command, providePanel } from './commands.js';
import { h, toast } from './ui.js';
import { monIcons, monButton, timecodeField, timeBar, token } from './program.js';

const NUDGE = 0.002;        // seek just inside the wanted frame, never on its edge
const STILL_LENGTH = 5;     // seconds a still image takes on the timeline

let root, video, image, wave, waveCanvas, waveHead, note, bar, now, durEl, playBtn, dragV, dragA, nameEl;
let timedBtns = [], editBtns = [];
let shownSource = null;     // the state.source object last synced to
let loadedUrl = null;       // what the media element has loaded
let loadFailed = false;
let playing = false;
let rate = 1;               // negative = backwards, as a stepped picture without sound
let rev = null;             // { t0, clock0 } while going backwards
let stopAt = null;          // "play in to out" stops here
let raf = 0;
let pending = null;         // a seek waiting for the element to finish the one before
let waveW = 0, waveH = 0, waveX = null, waveQueued = false;
let noteKey = null;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const src = () => state.source;
const media = () => (state.project ? mediaById(src().mediaId) : undefined);
const ready = (m) => !!m && rt.get(m.id)?.status === 'ready';
// True when a playable video or audio file is open (a still has no time to move through).
const timed = () => { const m = media(); return ready(m) && m.kind !== 'image' && !loadFailed; };
const length = () => (timed() ? ed.mediaLength(media()) : 0);

// The part an insert, overwrite or drag takes: In to Out, or the whole file. Same rule as A.sourceEdit.
function markedPart() {
  const m = media();
  if (!m) return { in: 0, dur: 0 };
  if (m.kind === 'image') return { in: 0, dur: STILL_LENGTH };
  const len = length();
  const a = q(Math.max(0, src().in ?? 0)), b = q(Math.min(len, src().out ?? len));
  return { in: a, dur: Math.max(0, q(b - a)) };
}

export function initSource(el) {
  root = el;
  nameEl = document.querySelector('#source-name');
  video = h('video', { id: 'src-video', class: 'mon-src-pic', playsInline: true, preload: 'auto', hidden: true, disablePictureInPicture: true });
  image = h('img', { id: 'src-image', class: 'mon-src-pic', alt: '', hidden: true });
  image.draggable = false;
  waveCanvas = h('canvas', { class: 'mon-wave-canvas' });
  waveHead = h('div', { class: 'mon-wave-head' });
  wave = h('div', { id: 'src-wave', class: 'mon-wave', hidden: true }, waveCanvas, waveHead);
  note = h('div', { id: 'src-note', class: 'mon-note' });
  const stage = h('div', { id: 'src-stage', class: 'mon-stage mon-src-stage' }, video, image, wave, note);

  bar = timeBar({
    id: 'src-timebar', label: 'Source time: click or drag to scrub, drag the ends of the range to change In and Out',
    duration: length, time: () => src().time,
    range: () => (timed() ? src() : { in: null, out: null }),
    onSeek: (t) => { pauseSource(); setTime(t); },
    onRange: dragMark,
  });
  now = timecodeField({
    id: 'src-tc', label: 'Source position', get: () => src().time, max: length,
    set: (t) => { if (timed()) { pauseSource(); setTime(t); } },
  });
  durEl = h('output', { id: 'src-dur', class: 'mon-tc mon-tc-dur', title: 'Length of the In to Out range, or of the whole file' });

  const btn = (id, cmd, icon, label, pri) => monButton({ id, cmd, icon, label, pri, panel: 'source' });
  playBtn = btn('src-play', 'play.toggle', monIcons.play, 'Play / stop', 1);
  playBtn.classList.add('mon-play');
  timedBtns = [
    btn('src-mark-in', 'mark.in', monIcons.markIn, 'Mark in', 2),
    btn('src-mark-out', 'mark.out', monIcons.markOut, 'Mark out', 2),
    btn('src-goto-in', 'mark.gotoIn', monIcons.gotoIn, 'Go to in', 4),
    btn('src-prev', 'play.stepBack', monIcons.stepBack, 'Step back one frame', 3),
    playBtn,
    btn('src-next', 'play.stepForward', monIcons.stepForward, 'Step forward one frame', 3),
    btn('src-goto-out', 'mark.gotoOut', monIcons.gotoOut, 'Go to out', 4),
  ];
  editBtns = [
    btn('src-insert', 'source.insert', monIcons.insert, 'Insert', 1),
    btn('src-overwrite', 'source.overwrite', monIcons.overwrite, 'Overwrite', 1),
  ];
  const grip = (id, only, icon, label, hint) => {
    const b = h('button', { id, type: 'button', class: 'icon-btn mon-btn mon-grip', html: icon, hidden: true, 'aria-label': label, title: `${label}: drag this onto a track` });
    b.addEventListener('pointerdown', (e) => startTimelineDrag(e, only, () => toast(hint)));
    b.addEventListener('click', (e) => { if (!e.detail) toast(hint); });
    return b;
  };
  dragV = grip('src-drag-video', 'video', monIcons.film, 'Drag video only', 'Drag this onto a track to add only the picture.');
  dragA = grip('src-drag-audio', 'audio', monIcons.wave, 'Drag audio only', 'Drag this onto a track to add only the sound.');
  const group = (...kids) => h('div', { class: 'mon-group' }, kids);
  const controls = h('div', { class: 'mon-controls mon-src-controls', id: 'source-controls' },
    h('div', { class: 'mon-left' }, now.el, dragV, dragA),
    h('div', { class: 'mon-center', role: 'toolbar', 'aria-label': 'Source transport' },
      group(timedBtns[0], timedBtns[1]), group(...timedBtns.slice(2)), group(...editBtns)),
    h('div', { class: 'mon-right' }, durEl));
  root.append(stage, bar.el, controls);

  video.addEventListener('loadedmetadata', () => { pending = null; seekTo(src().time); });
  video.addEventListener('seeked', () => {
    if (pending == null) return;
    const p = pending;
    pending = null;
    if (Math.abs(video.currentTime - p) > 0.4 / fps()) video.currentTime = p;
  });
  // The end of the file, or anything else that stops the element behind our back.
  video.addEventListener('pause', () => { if (playing && rate > 0) pauseSource(); });
  video.addEventListener('error', () => { if (loadedUrl) { loadFailed = true; paintSource(); } });

  // Dragging the picture takes picture and sound; a plain click on the waveform moves the playhead there.
  for (const pic of [video, image]) {
    pic.addEventListener('pointerdown', (e) => startTimelineDrag(e, null));
    pic.addEventListener('contextmenu', (e) => e.preventDefault());   // no browser menu offering its own video controls
  }
  wave.addEventListener('pointerdown', (e) => startTimelineDrag(e, null, (ev) => {
    const r = wave.getBoundingClientRect();
    pauseSource();
    setTime(clamp((ev.clientX - r.left) / r.width, 0, 1) * length());
  }));
  new ResizeObserver((entries) => {
    const r = entries[0].contentRect;
    waveW = r.width; waveH = r.height; waveX = null;
    queueWave();
  }).observe(wave);

  on('source', () => {
    if (state.source !== shownSource) {
      // A file was opened: stop what was playing, show it, and give this monitor the keyboard.
      shownSource = state.source;
      halt();
      if (state.focus !== 'source') A.focusPanel('source');
      paintSource();
      setTime(state.source.time || 0);
    } else { paintRange(); paintTime(); }
  });
  on('project', () => {
    if (src().mediaId && !media()) Object.assign(state.source, { mediaId: null, in: null, out: null, time: 0 });
    paintSource();
  });
  on('media', paintSource);
  on('peaks', (id) => { if (id === src().mediaId) queueWave(); });
  on('playstate', () => { if (state.playing) pauseSource(); });   // one monitor plays at a time

  // While this panel has focus the transport and marking keys act on the source. With nothing playable
  // open (or the panel showing Effect Controls instead) they fall through to the sequence, so Space
  // never does nothing.
  const own = {
    'play.toggle': () => (playing ? pauseSource() : play(1)),
    'play.back': () => shuttle(-1),
    'play.stop': pauseSource,
    'play.forward': () => shuttle(1),
    'play.inToOut': () => { const s = src(); pauseSource(); setTime(s.in ?? 0); play(1, s.out ?? length()); },
    'play.stepBack': () => step(-1),
    'play.stepForward': () => step(1),
    'play.stepBack5': () => step(-5),
    'play.stepForward5': () => step(5),
    'play.start': () => goTo(0),
    'play.end': () => goTo(length()),
    'seq.prevEdit': () => goToPoint(-1),
    'seq.nextEdit': () => goToPoint(1),
    'mark.in': () => mark('in', src().time),
    'mark.out': () => mark('out', src().time),
    'mark.clip': () => { src().in = 0; src().out = length(); emit('source'); },
    'mark.gotoIn': () => goTo(src().in ?? 0),
    'mark.gotoOut': () => goTo(src().out ?? length()),
    'mark.clearIn': () => mark('in', null),
    'mark.clearOut': () => mark('out', null),
    'mark.clearInOut': () => { src().in = src().out = null; emit('source'); },
  };
  const handlers = {};
  for (const [id, fn] of Object.entries(own)) handlers[id] = () => (timed() && !root.hidden ? fn() : command(id).run());
  // An edit made from here selects the new clips, which would flip this panel to Effect Controls;
  // announcing the source again keeps the Source monitor in front for the next edit.
  for (const id of ['source.insert', 'source.overwrite']) handlers[id] = () => { command(id).run(); emit('source'); };
  providePanel('source', handlers);

  // The first 'project' event paints the rest; until then the panel is simply empty.
  for (const b of [...timedBtns, ...editBtns]) b.disabled = true;
  paintNote('none');
}

// ---------- transport ----------
function seekTo(t) {
  if (!loadedUrl || video.readyState < 1) return;   // 'loadedmetadata' seeks once the file is open
  const target = Math.max(0, Math.min(t + NUDGE, (video.duration || t + 1) - 0.01));
  if (video.seeking) pending = target;
  else if (Math.abs(video.currentTime - target) > 1e-4) { video.currentTime = target; pending = null; }
}
function setTime(t) {
  const s = src();
  s.time = clamp(playing ? t : q(t), 0, length());
  if (!playing) seekTo(s.time);
  paintTime();
}
function play(r = 1, until = null) {
  if (!timed()) return;
  pauseProgram();
  const s = src(), len = length();
  if (playing && rate > 0) s.time = Math.min(video.currentTime, len);
  if (r > 0 && until == null && s.time >= len - 0.5 / fps()) s.time = 0;   // Play at the end starts over
  rate = r; stopAt = until; playing = true; pending = null;
  if (r > 0) {
    rev = null;
    if (video.paused && Math.abs(video.currentTime - s.time) > 0.03) video.currentTime = s.time;
    video.playbackRate = r;
    video.muted = r > 2;     // sound at normal and double speed only, like the Program monitor
    video.play().catch((err) => {
      // Sound is blocked until the page is clicked: keep the picture moving.
      if (err && err.name === 'NotAllowedError') { video.muted = true; video.play().catch(() => {}); }
    });
  } else {
    if (!video.paused) video.pause();
    rev = { t0: s.time, clock0: performance.now() };
  }
  paintPlay();
  if (!raf) raf = requestAnimationFrame(tick);
}
// Stops the transport without settling the position (used when another file takes over).
function halt() {
  if (!playing) return false;
  playing = false; rate = 1; rev = null; stopAt = null;
  if (!video.paused) video.pause();
  video.playbackRate = 1;
  paintPlay();
  return true;
}
function pauseSource() {
  const forward = rate > 0;
  if (!halt()) return;
  const s = src();
  s.time = clamp(q(forward ? video.currentTime : s.time), 0, length());
  seekTo(s.time);
  paintTime();
}
// J and L: each press in the same direction doubles the speed (up to 8x); the other direction turns round.
function shuttle(dir) {
  play(dir > 0 ? (playing && rate > 0 ? Math.min(8, rate * 2) : 1) : (playing && rate < 0 ? Math.max(-8, rate * 2) : -1));
}
function step(frames) { pauseSource(); setTime(q(src().time) + frames / fps()); }
function goTo(t) { pauseSource(); setTime(t); }
// Up and Down: the previous or next of start, In, Out and end.
function goToPoint(dir) {
  const s = src(), t = q(s.time);
  const pts = [0, s.in, s.out, length()].filter((x) => x != null).sort((a, b) => a - b);
  const next = dir > 0 ? pts.find((x) => x > t + 1e-4) : pts.reverse().find((x) => x < t - 1e-4);
  if (next != null) goTo(next);
}
function tick(clock) {
  raf = 0;
  if (!playing) return;
  if (root.hidden) { pauseSource(); return; }   // the panel was switched to Effect Controls
  const s = src(), len = length();
  if (rate > 0) {
    const end = stopAt ?? len;
    if (video.ended || video.currentTime >= end - 1e-3) { halt(); setTime(end); return; }
    s.time = Math.min(video.currentTime, len);
  } else {
    const t = rev.t0 + ((clock - rev.clock0) / 1000) * rate;
    if (t <= 0) { halt(); setTime(0); return; }
    s.time = t;
    seekTo(q(t));
  }
  paintTime();
  raf = requestAnimationFrame(tick);
}

// ---------- In and Out ----------
function mark(which, t) {
  const s = src();
  s[which] = t == null ? null : clamp(q(t), 0, length());
  if (s.in != null && s.out != null && s.out <= s.in) s[which === 'in' ? 'out' : 'in'] = null;
  emit('source');
}
let markBefore = null;   // In and Out as they were when a drag on the time bar began, for Escape
function dragMark(which, t, phase) {
  const s = src();
  if (phase === 'cancel') { Object.assign(s, markBefore); markBefore = null; emit('source'); return; }
  markBefore ||= { in: s.in, out: s.out };
  const f = 1 / fps();
  let v = q(t);
  if (which === 'in' && s.out != null) v = Math.min(v, s.out - f);
  if (which === 'out' && s.in != null) v = Math.max(v, s.in + f);
  s[which] = clamp(v, 0, length());
  if (phase === 'end') markBefore = null;
  emit('source');
}

// ---------- drag to the timeline ----------
// only: null (picture and sound), 'video' or 'audio'. onClick runs when the press ends without a drag.
function startTimelineDrag(e, only, onClick) {
  if (e.button !== 0) return;
  const m = media();
  if (!ready(m)) return;
  e.preventDefault();
  const part = markedPart();
  // The timeline decides the tracks from the kind of file it is given, so one kind is offered as that kind.
  const item = only === 'video' ? { ...m, hasAudio: false } : only === 'audio' ? { ...m, kind: 'audio', hasAudio: true } : m;
  const opts = m.kind === 'image' ? {} : { in: part.in, dur: part.dur, ...(only ? { only } : {}) };
  const el = e.currentTarget, x0 = e.clientX, y0 = e.clientY;
  let ghost = null, over = false;
  try { el.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
  const move = (ev) => {
    if (!ghost) {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5 || !(part.dur > 0)) return;
      ghost = h('div', { class: 'mon-ghost', text: m.name + (only ? ` · ${only} only` : '') });
      document.body.append(ghost);
    }
    ghost.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 10}px)`;
    over = binDragOver(ev.clientX, ev.clientY, item, opts);
    ghost.classList.toggle('over', over);
  };
  const stop = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', cancel);
    window.removeEventListener('keydown', key, true);
    if (ghost) ghost.remove();
  };
  const up = (ev) => {
    stop();
    if (ghost && over && binDrop(item, opts)) { emit('source'); return; }   // stay in front, as after an insert
    binDragEnd();
    if (!ghost && onClick) onClick(ev);
  };
  const cancel = () => { stop(); binDragEnd(); };
  const key = (ev) => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault(); ev.stopPropagation();
    cancel();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', cancel);
  window.addEventListener('keydown', key, true);
}

// ---------- painting ----------
function paintTime() {
  now.paint();
  bar.placeHead();
  if (wave.hidden || !(waveW > 0)) return;
  const x = Math.round((src().time / Math.max(1e-6, length())) * waveW * 2) / 2;
  if (x !== waveX) { waveX = x; waveHead.style.transform = `translateX(${x}px)`; }
}
function paintRange() {
  bar.paint();
  durEl.textContent = tc(markedPart().dur);
  queueWave();
}
function paintPlay() {
  playBtn.innerHTML = playing ? monIcons.stop : monIcons.play;
  playBtn.setAttribute('aria-label', playing ? 'Stop' : 'Play');
}
// Everything that depends on which file is open and whether it can be shown.
function paintSource() {
  const m = media();
  const r = m ? rt.get(m.id) : null;
  let status = !m ? 'none' : r ? r.status : 'missing';
  const url = status === 'ready' && m.kind !== 'image' ? playUrl(m.id) : null;
  if (url !== loadedUrl) {
    pauseSource();
    loadedUrl = url; loadFailed = false; pending = null;
    if (url) video.src = url; else { video.removeAttribute('src'); video.load(); }
  }
  if (status === 'ready' && loadFailed) status = 'error';
  const kind = status === 'ready' ? m.kind : null;
  video.hidden = kind !== 'video';
  image.hidden = kind !== 'image';
  wave.hidden = kind !== 'audio';
  if (kind === 'image') { if (image.src !== r.url) image.src = r.url; } else if (image.hasAttribute('src')) image.removeAttribute('src');
  nameEl.textContent = m ? m.name : '(no clip)';
  paintNote(status, m, r);
  for (const b of timedBtns) b.disabled = !kind || kind === 'image';
  for (const b of editBtns) b.disabled = !kind;
  dragV.hidden = !kind || kind === 'audio';
  dragA.hidden = !(kind === 'audio' || (kind === 'video' && m.hasAudio));
  paintRange();
  paintTime();
  paintPlay();
}
function paintNote(status, m, r) {
  const key = status === 'ready' ? '' : `${status}:${m ? m.id : ''}:${(r && r.note) || ''}`;
  if (key === noteKey) return;
  noteKey = key;
  note.textContent = '';
  note.hidden = status === 'ready';
  if (status === 'none') note.append(h('p', { text: 'Double-click a file in the Project panel to open it here.' }));
  else if (status === 'loading') note.append(h('p', { text: `Loading “${m.name}”…` }));
  else if (status === 'missing') {
    note.append(h('strong', { text: 'Media offline' }),
      h('p', { text: `“${m.name}” is not in this page yet. Choose the file to link it.` }),
      h('button', { id: 'src-locate', type: 'button', class: 'chip-btn', text: 'Locate file…', title: 'Choose the file for this item, whatever it is called', onclick: () => locate(m) }));
  } else if (status === 'error') {
    note.append(h('strong', { text: 'This file cannot be played here' }), h('p', { text: (r && r.note) || m.name }));
  }
}
function locate(m) {
  const pick = h('input', { type: 'file', accept: m.kind === 'audio' ? 'audio/*' : 'video/*,image/*' });
  pick.addEventListener('change', () => { if (pick.files[0]) A.locateMedia(m, pick.files[0]); });
  pick.click();
}

// ---------- waveform of an audio file ----------
function queueWave() {
  if (waveQueued || wave.hidden) return;
  waveQueued = true;
  requestAnimationFrame(drawWave);
}
function drawWave() {
  waveQueued = false;
  if (wave.hidden || !(waveW > 0) || !(waveH > 0)) return;
  const dpr = window.devicePixelRatio || 1;
  const pw = Math.round(waveW * dpr), ph = Math.round(waveH * dpr);
  if (waveCanvas.width !== pw || waveCanvas.height !== ph) { waveCanvas.width = pw; waveCanvas.height = ph; }
  const g = waveCanvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, waveW, waveH);
  const len = length(), mid = waveH / 2, s = src();
  if (len > 0 && (s.in != null || s.out != null)) {
    const a = ((s.in ?? 0) / len) * waveW, b = ((s.out ?? len) / len) * waveW;
    g.globalAlpha = 0.08; g.fillStyle = token('--text');
    g.fillRect(a, 0, Math.max(1, b - a), waveH);
    g.globalAlpha = 1;
  }
  const r = rt.get(s.mediaId);
  const peaks = r && r.peaks;
  g.fillStyle = token('--clip-audio');
  if (!peaks || !(len > 0)) { g.fillRect(0, Math.round(mid), waveW, 1); return; }
  const n = Math.min(peaks.length, Math.ceil(len * (r.peaksRate || 100)));
  for (let x = 0; x < waveW; x++) {
    const i0 = Math.floor((x / waveW) * n), i1 = Math.min(n, Math.max(i0 + 1, Math.floor(((x + 1) / waveW) * n)));
    let pk = 0;
    for (let i = i0; i < i1; i++) if (peaks[i] > pk) pk = peaks[i];
    const amp = Math.max(0.5, Math.min(1, pk) * (mid - 6));
    g.fillRect(x, mid - amp, 1, amp * 2);
  }
  paintTime();
}
