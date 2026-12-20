// Effect Controls: the settings of the selected clips as twirl-down sections of blue, scrubbable values,
// or the sequence settings when nothing is selected.
//
// The panel is built once per selection. After that, every change (made here, on the picture, or by
// undo) only repaints the values already on screen, so a control is never replaced while it is in use.

import { state, on, emit, commit, revert, clipById, trackById, mediaById, clipEnd, seqDuration, tc, TEXT_DEFAULTS } from './store.js';
import { A } from './actions.js';
import { run, keyText, providePanel } from './commands.js';
import { h, toast } from './ui.js';
import { listFonts, ensureFont, fontStatus, importFontFile, rememberTextStyle, pinText } from './text.js';

const OPEN_KEY = 'cutroom.fx.open';
const DB_MIN = -60, DB_MAX = 6;   // the level scale; its bottom end is silence

// Level in decibels <-> the clip's gain. Anything at or below the bottom of the scale is silence.
export const dbToGain = (db) => (db <= DB_MIN ? 0 : Math.min(2, 10 ** (db / 20)));
export const gainToDb = (gain) => (gain > 0 ? 20 * Math.log10(gain) : -Infinity);

let body = null;        // the scrolling list inside #effects-body
let shape = null;       // what the panel was last built for; a different selection rebuilds it
let updaters = [];      // one per control on screen: re-reads the project and repaints its value
let cleanups = [];      // run before a rebuild, to finish edits that are still open
let memo = null, memoRev = -1;
let open = {};          // section id -> false when twirled shut (kept between selections and visits)
let lastStroke = { color: '#000000', width: 2 };   // what ticking Stroke or Background starts from
let lastBox = { color: '#000000', pad: 12 };

export function initEffectControls(root) {
  try { open = JSON.parse(localStorage.getItem(OPEN_KEY)) || {}; } catch { open = {}; }
  body = h('div', { id: 'fx-body', class: 'fx' });
  root.append(body);
  on('project', sync);
  on('selection', () => { memo = null; sync(); });
  on('live', refresh);
  on('binsel', refresh);
  on('fonts', refresh);
  // While this panel is the active one, Delete and Cut leave the clip being adjusted alone, as in a
  // desktop editor: click the clip in the timeline first.
  const keep = () => {};
  providePanel('effects', { 'edit.clear': keep, 'edit.rippleDelete': keep, 'edit.cut': keep });
}

// The selected clips, split by what can be changed on them: `pic` are on video tracks, `snd` on audio
// tracks; `text` and `media` are the picture clips when all of them are text, or all of them footage.
function picked() {
  if (memo && memoRev === state.rev) return memo;
  const clips = [...state.sel].map(clipById).filter(Boolean);
  const kind = (c) => trackById(c.trackId)?.kind;
  const pic = clips.filter((c) => kind(c) === 'video');
  memo = {
    clips, pic,
    snd: clips.filter((c) => kind(c) === 'audio'),
    text: pic.length && pic.every((c) => c.text) ? pic : [],
    media: pic.length && pic.every((c) => !c.text) ? pic : [],
  };
  memoRev = state.rev;
  return memo;
}
const shapeOf = (s) => `${s.clips.map((c) => c.id).join(',')}|${s.pic.length}|${s.snd.length}|${s.text.length}|${s.media.length}`;

function sync() {
  if (!state.project) return;
  const next = shapeOf(picked());
  if (next !== shape) {
    // Set first: an open edit that commits while it is being finished comes back here, and must not rebuild twice.
    shape = next;
    for (const fn of cleanups.splice(0)) fn();
    build(picked());
  }
  refresh();
}
function refresh() { for (const fn of updaters) fn(); }

function build(s) {
  const focusId = body.contains(document.activeElement) ? document.activeElement.id : '';
  updaters = [];
  body.textContent = '';
  body.append(...(s.clips.length ? clipView(s) : sequenceView()));
  if (focusId) document.getElementById(focusId)?.focus();
}

// ---------- small pieces ----------
const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  twirl: svg('<path d="m9 6 6 6-6 6"/>'),
  reset: svg('<path d="M4.5 5v5h5"/><path d="M5.2 14.5a7.5 7.5 0 1 0 .6-6.2L4.5 10"/>'),
  left: svg('<path d="M4 6h16M4 10h9M4 14h16M4 18h9"/>'),
  center: svg('<path d="M4 6h16M7.5 10h9M4 14h16M7.5 18h9"/>'),
  right: svg('<path d="M4 6h16M11 10h9M4 14h16M11 18h9"/>'),
};
const seq = () => state.project.seq;
const setText = (el, s) => { if (el.textContent !== s) el.textContent = s; };
const allSame = (list) => list.every((v) => v === list[0]);
// 1.0, never "-0.0".
const fixed = (v, dec) => (Number(v.toFixed(dec)) || 0).toFixed(dec);
const each = (targets, write) => (v) => { for (const c of targets()) write(c, v); };

function resetBtn(id, label, fn, done = commit) {
  return h('button', { type: 'button', id, class: 'fx-reset', html: ICON.reset, title: label, 'aria-label': label, onclick: () => { fn(); done(); } });
}
// One property: its name, its value controls, and a button that puts it back to its default.
function row(name, controls, reset, cls = '') {
  return h('div', { class: 'fx-row' + (cls ? ' ' + cls : '') },
    h('span', { class: 'fx-name', text: name, title: name }), h('span', { class: 'fx-vals' }, controls), reset || h('span'));
}
function section(id, title, rows, onReset, done) {
  const bodyEl = h('div', { class: 'fx-sec-body', id: 'fx-sec-' + id, hidden: open[id] === false }, rows);
  const twirl = h('button', {
    type: 'button', id: 'fx-twirl-' + id, class: 'fx-twirl', 'aria-expanded': String(open[id] !== false), 'aria-controls': bodyEl.id,
    title: `Show or hide ${title}`, html: ICON.twirl,
    onclick: () => {
      open[id] = bodyEl.hidden;
      bodyEl.hidden = !open[id];
      twirl.setAttribute('aria-expanded', String(open[id]));
      try { localStorage.setItem(OPEN_KEY, JSON.stringify(open)); } catch { /* storage off: kept for this visit only */ }
    },
  });
  twirl.append(h('span', { text: title }));
  return h('section', { class: 'fx-sec', 'data-sec': id },
    h('header', { class: 'fx-sec-head' }, twirl, onReset ? resetBtn('fx-resetall-' + id, `Reset ${title}`, onReset, done) : null), bodyEl);
}
const group = (text) => h('div', { class: 'fx-group', text });

// A blue number. Drag it sideways to change it (Shift = ten times faster, Alt = ten times finer), click it
// or press Enter to type, Escape to cancel. Reached with Tab, the up and down arrows step it.
// p: { id, label, unit, dec, step (per pixel dragged), nudge (per arrow press), min, max, show(v), parse(text),
//      get() -> one value per target, set(values), live(), commit(), cancel() }
function number(p) {
  const dec = p.dec ?? 1;
  const fit = (v) => Number(Math.min(p.max ?? Infinity, Math.max(p.min ?? -Infinity, v)).toFixed(dec)) || 0;
  const show = p.show || ((v) => fixed(v, dec) + (p.unit || ''));
  const live = p.live || (() => emit('live'));
  const done = p.commit || commit;
  const cancel = p.cancel || revert;
  const val = h('span', { id: p.id, class: 'fx-num', role: 'spinbutton', tabIndex: 0, 'aria-label': p.label, title: `${p.label}: drag to change, click to type` });
  const wrap = h('span', { class: 'fx-num-wrap' }, val);
  let input = null, drag = null, stepping = false;

  updaters.push(() => {
    const vals = p.get();
    const text = vals.length && allSame(vals.map(show)) ? show(vals[0]) : '—';
    setText(val, text);
    if (text === '—') val.removeAttribute('aria-valuenow'); else val.setAttribute('aria-valuenow', String(vals[0]));
    val.setAttribute('aria-valuetext', text === '—' ? 'Mixed values' : text);
  });

  val.addEventListener('pointerdown', (e) => {
    const start = p.get();
    if (e.button !== 0 || !start.length || input) return;
    const x0 = e.clientX;
    let lastX = x0, delta = 0, moved = false;
    const move = (ev) => {
      if (!moved) {
        if (Math.abs(ev.clientX - x0) < 3) return;   // a click, not a drag, until the pointer really moves
        moved = true;
        document.body.classList.add('fx-scrubbing');
      }
      delta += (ev.clientX - lastX) * (p.step ?? 1) * (ev.shiftKey ? 10 : ev.altKey ? 0.1 : 1);
      lastX = ev.clientX;
      p.set(start.map((v) => fit(v + delta)));
      live();
    };
    const stop = () => {
      drag = null;
      document.body.classList.remove('fx-scrubbing');
      val.removeEventListener('pointermove', move);
      val.removeEventListener('pointerup', up);
      val.removeEventListener('pointercancel', abort);
      try { val.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    };
    // After a drag the number gives the keyboard back, so the arrow keys move the playhead again.
    const up = () => { stop(); if (moved) { val.blur(); done(); } else type(false); };
    const abort = () => { stop(); if (moved) { val.blur(); cancel(); } };
    drag = { abort };
    try { val.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    val.addEventListener('pointermove', move);
    val.addEventListener('pointerup', up);
    val.addEventListener('pointercancel', abort);
  });

  // Typing: the number becomes a field. Enter or leaving it applies, Escape puts the old value back.
  function type(fromKeys, first = null) {
    const vals = p.get();
    if (input || !vals.length) return;
    input = h('input', {
      type: 'text', class: 'fx-num-in', inputMode: 'decimal', autocomplete: 'off', 'aria-label': p.label,
      value: first ?? (allSame(vals.map(show)) ? String(fit(vals[0])) : ''),
    });
    const field = input;
    field.spellcheck = false;
    let settled = false;
    const finish = (apply, refocus) => {
      if (settled) return;
      settled = true;
      // A field left behind by a rebuilt panel applies nothing: its clips are no longer the selection.
      const v = apply && wrap.isConnected ? (p.parse || parseNumber)(field.value) : NaN;
      input = null;
      wrap.classList.remove('typing');
      field.remove();
      if (!Number.isNaN(v)) { p.set(p.get().map(() => fit(v))); done(); }
      if (refocus) val.focus();
    };
    field.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      e.preventDefault(); e.stopPropagation();
      finish(e.key === 'Enter', fromKeys);
    });
    field.addEventListener('blur', () => finish(true, false));
    wrap.classList.add('typing');
    wrap.append(field);
    field.focus();
    if (first === null) field.select();
  }

  val.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey) return;
    if (e.key === 'Escape' && drag) { e.stopPropagation(); drag.abort(); return; }
    if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); e.stopPropagation(); type(true); return; }
    // A digit starts typing a new value (the key itself lands in the field); Backspace starts from empty.
    if (/^\d$/.test(e.key) && !e.altKey) { e.stopPropagation(); type(true, ''); return; }
    if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); e.stopPropagation(); type(true, ''); return; }
    const dir = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
    if (!dir || !p.get().length) return;
    e.preventDefault(); e.stopPropagation();
    const amount = dir * (p.nudge ?? 1) * (e.shiftKey ? 10 : e.altKey ? 0.1 : 1);
    p.set(p.get().map((v) => fit(v + amount)));
    live();
    stepping = true;
  });
  // Holding an arrow key is one change: it is recorded when the key comes up.
  const settle = () => { if (stepping) { stepping = false; done(); } };
  val.addEventListener('keyup', (e) => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') settle(); });
  val.addEventListener('blur', settle);
  return wrap;
}
const parseNumber = (s) => parseFloat(String(s).trim().replace(',', '.'));
// A numeric property of clips: which clips, how to read the number shown, how to store it.
const prop = (targets, read, write) => ({ get: () => targets().map(read), set: (vals) => targets().forEach((c, i) => write(c, vals[i])) });

// p: { id, label, text (shown beside the box), get() -> one boolean per target, set(on), commit() }
function check(p) {
  const box = h('input', { type: 'checkbox', id: p.id, class: 'fx-check', title: p.label, 'aria-label': p.label });
  box.addEventListener('change', () => { p.set(box.checked); (p.commit || commit)(); });
  // Space plays and stops everywhere in the editor, so Enter ticks a focused box.
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); box.click(); } });
  updaters.push(() => {
    const v = p.get();
    box.checked = v.length > 0 && v.every(Boolean);
    box.indeterminate = v.some(Boolean) && !v.every(Boolean);
  });
  return p.text ? h('label', { class: 'fx-check-label', title: p.label }, box, h('span', { text: p.text })) : box;
}

// p: { id, label, fallback() -> colour shown when no target has one, get() -> one colour (or null) per target, set(hex), commit() }
function colour(p) {
  const well = h('input', { type: 'color', id: p.id, class: 'fx-colour', title: p.label, 'aria-label': p.label });
  well.addEventListener('input', () => { p.set(well.value.toLowerCase()); emit('live'); });
  well.addEventListener('change', () => { p.set(well.value.toLowerCase()); (p.commit || commit)(); });
  updaters.push(() => {
    const v = p.get().filter(Boolean);
    const c = v[0] || p.fallback();
    if (well.value !== c) well.value = c;
    well.classList.toggle('fx-mixed', !allSame(v));
  });
  return well;
}

// A row of buttons where the pressed one is the current value.
// p: { label, options: [{ id, value, text, icon, title }], get() -> one value per target, set(value), commit() }
function choice(p) {
  const buttons = p.options.map((o) => h('button', {
    type: 'button', id: o.id, class: o.icon ? 'fx-btn fx-icon' : 'fx-btn', title: o.title, 'aria-label': o.title, 'aria-pressed': 'false',
    html: o.icon || null, text: o.icon ? null : o.text,
    onclick: () => { p.set(o.value); (p.commit || commit)(); },
  }));
  updaters.push(() => {
    const v = p.get();
    p.options.forEach((o, i) => buttons[i].setAttribute('aria-pressed', String(v.length > 0 && v.every((x) => x === o.value))));
  });
  return h('span', { class: 'fx-choice', role: 'group', 'aria-label': p.label }, buttons);
}

function readout(id, label, read) {
  const el = h('output', { id, class: 'fx-read', title: label });
  updaters.push(() => setText(el, read()));
  return el;
}

// ---------- a selection of clips ----------
const nameOf = (c) => c.name || (c.text ? c.text.content.split('\n')[0].trim() || 'Text' : mediaById(c.mediaId)?.name || 'Missing media');

function clipView(s) {
  const name = h('span', { id: 'fx-clip-name', class: 'fx-clip-name' });
  const tracks = h('span', { id: 'fx-clip-track', class: 'fx-clip-track', title: 'Track' });
  updaters.push(() => {
    const { clips } = picked();
    const names = [...new Set(clips.map(nameOf))];
    setText(name, names.length === 1 ? names[0] : `${clips.length} clips selected`);
    name.title = name.textContent;
    setText(tracks, [...new Set(clips.map((c) => c.trackId))].join(' + '));
  });
  return [
    h('div', { class: 'fx-head' }, name, tracks),
    s.text.length ? [group('Graphics'), textSection(), typewriterSection()] : null,
    s.pic.length ? [group('Video'), motionSection(s.media.length > 0), opacitySection(), s.media.length ? keySection() : null] : null,
    s.snd.length ? [group('Audio'), volumeSection()] : null,
    clipSection(),
  ].flat(2).filter(Boolean);
}

function motionSection(framing) {
  const pic = () => picked().pic;
  const x = prop(pic, (c) => seq().width / 2 + c.x, (c, v) => { c.x = v - seq().width / 2; });
  const y = prop(pic, (c) => seq().height / 2 + c.y, (c, v) => { c.y = v - seq().height / 2; });
  const scale = prop(pic, (c) => c.scale * 100, (c, v) => { c.scale = v / 100; });
  const rot = prop(pic, (c) => c.rot, (c, v) => { c.rot = v; });
  return section('motion', 'Motion', [
    row('Position', [
      number({ id: 'fx-pos-x', label: 'Position, horizontal', ...x }),
      number({ id: 'fx-pos-y', label: 'Position, vertical', ...y }),
    ], resetBtn('fx-reset-position', 'Reset position', each(pic, (c) => { c.x = 0; c.y = 0; }))),
    row('Scale', number({ id: 'fx-scale', label: 'Scale, percent', min: 10, max: 500, step: 0.5, ...scale }),
      resetBtn('fx-reset-scale', 'Reset scale', each(pic, (c) => { c.scale = 1; }))),
    framing ? row('', choice({
      label: 'Framing at 100%',
      options: [
        { id: 'fx-fit', value: 'fit', text: 'Fit to frame', title: 'At 100%, show the whole picture, with bars if needed' },
        { id: 'fx-fill', value: 'fill', text: 'Fill frame', title: 'At 100%, fill the frame, cropping the edges' },
      ],
      get: () => pic().map((c) => c.fit), set: each(pic, (c, v) => { c.fit = v; }),
    }), null, 'fx-sub') : null,
    row('Rotation', number({ id: 'fx-rot', label: 'Rotation, degrees', unit: '°', min: -3600, max: 3600, step: 0.5, ...rot }),
      resetBtn('fx-reset-rotation', 'Reset rotation', each(pic, (c) => { c.rot = 0; }))),
  ], each(pic, (c) => { c.x = 0; c.y = 0; c.scale = 1; c.rot = 0; if (framing) c.fit = 'fit'; }));
}

function opacitySection() {
  const pic = () => picked().pic;
  const opacity = prop(pic, (c) => c.opacity * 100, (c, v) => { c.opacity = v / 100; });
  const reset = each(pic, (c) => { c.opacity = 1; });
  return section('opacity', 'Opacity', [
    row('Opacity', number({ id: 'fx-opacity', label: 'Opacity, percent', unit: ' %', min: 0, max: 100, step: 0.5, ...opacity }),
      resetBtn('fx-reset-opacity', 'Reset opacity', reset)),
  ], reset);
}

// Green-screen overlays: one colour of the clip is made see-through.
function keySection() {
  const pic = () => picked().pic;
  const KEY = '#00d000';
  let last = KEY;
  const reset = each(pic, (c) => { c.key = null; });
  const keyColour = colour({ id: 'fx-key-color', label: 'Colour to remove', fallback: () => last, get: () => pic().map((c) => c.key), set: each(pic, (c, hex) => { last = hex; c.key = hex; }) });
  updaters.push(() => keyColour.classList.toggle('fx-off', !pic().some((c) => c.key)));
  return section('key', 'Colour key', [
    h('div', { class: 'fx-row fx-wide' },
      check({ id: 'fx-key', label: 'Remove background colour', text: 'Remove background colour', get: () => pic().map((c) => !!c.key), set: each(pic, (c, on) => { c.key = on ? last : null; }) }),
      keyColour,
      resetBtn('fx-reset-key', 'Reset colour key', reset)),
  ], reset);
}

function volumeSection() {
  const snd = () => picked().snd;
  const level = prop(snd, (c) => Math.max(DB_MIN, gainToDb(c.vol)), (c, v) => { c.vol = dbToGain(v); });
  const showDb = (v) => (v <= DB_MIN ? '-∞ dB' : fixed(v, 1) + ' dB');
  const slider = h('input', { type: 'range', id: 'fx-level-slider', class: 'fx-slider', min: String(DB_MIN), max: String(DB_MAX), step: '0.1', title: 'Level', 'aria-label': 'Level in decibels' });
  const fromSlider = () => level.set(snd().map(() => Number(slider.value)));
  slider.addEventListener('input', () => { fromSlider(); emit('live'); });
  slider.addEventListener('change', () => { fromSlider(); commit(); });
  // Keep the arrow keys for the slider while it has focus, rather than for the playhead.
  slider.addEventListener('keydown', (e) => { if (/^(Arrow|Home|End|Page)/.test(e.key)) e.stopPropagation(); });
  updaters.push(() => {
    const v = level.get();
    const db = v.length ? v[0] : 0;
    if (Math.abs(Number(slider.value) - db) > 0.05) slider.value = String(db);
    slider.setAttribute('aria-valuetext', v.length && allSame(v.map(showDb)) ? showDb(v[0]) : 'Mixed values');
  });
  return section('volume', 'Volume', [
    row('Level', [slider, number({
      id: 'fx-level', label: 'Level, decibels', min: DB_MIN, max: DB_MAX, step: 0.1, nudge: 0.5, show: showDb,
      parse: (s) => (/inf|∞/i.test(s) ? DB_MIN : parseNumber(s)), ...level,
    })], resetBtn('fx-reset-level', 'Reset level to 0 dB', each(snd, (c) => { c.vol = 1; }))),
    row('Mute', check({ id: 'fx-mute', label: 'Mute this sound', get: () => snd().map((c) => c.mute), set: each(snd, (c, on) => { c.mute = on; }) })),
  ], each(snd, (c) => { c.vol = 1; c.mute = false; }));
}

// ---------- text ----------
const textOf = () => picked().text;
// Records a change to how text looks, and makes it the look new text starts from.
function textDone() {
  const first = textOf()[0];
  if (first) {
    rememberTextStyle(first.text);
    if (first.text.stroke) lastStroke = { ...first.text.stroke };
    if (first.text.box) lastBox = { ...first.text.box };
  }
  commit();
}
const textProp = (read, write) => prop(textOf, (c) => read(c.text), (c, v) => write(c.text, v));
const textSet = (write) => each(textOf, (c, v) => write(c.text, v));
const textReset = (id, label, write) => resetBtn(id, label, each(textOf, (c) => write(c.text)), textDone);
// The same, for changes that resize the text: its first line and its aligned edge stay where they are.
const resize = (c, change) => { const pin = pinText(c); change(c.text); pin(); };
const sizeProp = (read, write) => prop(textOf, (c) => read(c.text), (c, v) => resize(c, (t) => write(t, v)));
const sizeReset = (id, label, write) => resetBtn(id, label, each(textOf, (c) => resize(c, write)), textDone);

function sourceText() {
  const ta = h('textarea', { id: 'fx-text-content', class: 'fx-textarea', rows: 2, title: 'Source text', 'aria-label': 'Source text' });
  ta.spellcheck = false;
  let timer = 0, dirty = false;
  // Typing shows on the picture at once; it becomes one undo step when the typing pauses or the field is left.
  const settle = () => { clearTimeout(timer); if (dirty) { dirty = false; commit(); } };
  ta.addEventListener('input', () => {
    for (const c of textOf()) resize(c, (t) => { t.content = ta.value; });
    dirty = true;
    emit('live');
    clearTimeout(timer);
    timer = setTimeout(settle, 1000);
  });
  ta.addEventListener('blur', settle);
  cleanups.push(settle);
  updaters.push(() => {
    const v = textOf().map((c) => c.text.content);
    const same = allSame(v);
    const next = same ? v[0] ?? '' : '';
    if (ta.value !== next) ta.value = next;
    ta.placeholder = same ? '' : '— (different texts)';
  });
  return ta;
}

function fontPicker() {
  const ADD = ':add', MIXED = ':mixed';
  const sel = h('select', { id: 'fx-text-font', class: 'fx-select', title: 'Font', 'aria-label': 'Font' });
  const file = h('input', { type: 'file', id: 'fx-font-file', accept: '.ttf,.otf,.woff,.woff2', hidden: true, 'aria-label': 'Font file' });
  const note = h('div', { id: 'fx-text-font-note', class: 'fx-note', hidden: true, role: 'status' });
  const used = () => [...new Set(textOf().map((c) => c.text.font))];
  let listed = '';
  const paint = () => {
    const fonts = listFonts(), cur = used();
    const known = new Set(fonts.map((f) => f.name));
    const sig = fonts.map((f) => f.name).join('\n') + '\n\n' + cur.join('\n');
    if (sig !== listed) {
      listed = sig;
      sel.textContent = '';
      if (cur.length > 1) sel.append(h('option', { value: MIXED, text: '—' }));
      const groups = new Map();
      for (const name of cur) if (!known.has(name)) fonts.unshift({ name, group: 'In this project' });
      for (const f of fonts) {
        if (!groups.has(f.group)) groups.set(f.group, h('optgroup', { label: f.group }));
        groups.get(f.group).append(h('option', { value: f.name, text: f.name }));
      }
      sel.append(...groups.values(), h('option', { value: ADD, text: 'Add font file…' }));
    }
    const value = cur.length === 1 ? cur[0] : MIXED;
    if (sel.value !== value) sel.value = value;
    const st = cur.length === 1 ? fontStatus(cur[0]) : 'ready';
    note.hidden = st === 'ready';
    note.classList.toggle('fx-warn', st === 'failed');
    setText(note, st === 'loading' ? 'Loading this font…'
      : st !== 'failed' ? ''
      : known.has(cur[0]) ? 'This font could not be loaded, so the text shows in a substitute. It loads when the connection is back.'
      : 'This font is not on this computer, so the text shows in a substitute. Add its font file to use it.');
  };
  const apply = (name) => {
    for (const c of textOf()) resize(c, (t) => { t.font = name; });
    ensureFont(name, textOf().map((c) => c.text.content).join(''));
    textDone();
  };
  sel.addEventListener('change', () => {
    if (sel.value === ADD) { paint(); file.click(); } else if (sel.value !== MIXED) apply(sel.value);
  });
  file.addEventListener('change', async () => {
    const chosen = file.files[0];
    file.value = '';
    if (!chosen) return;
    const res = await importFontFile(chosen);
    if (!res) { toast('That file is not a font this browser can use. Choose a TTF, OTF, WOFF or WOFF2 file.', { error: true }); return; }
    apply(res.name);
    toast(res.persisted ? `Added the font “${res.name}”. It stays in this browser.` : `Added the font “${res.name}”. This browser will not keep it, so add it again after a reload.`);
  });
  for (const c of textOf()) ensureFont(c.text.font, c.text.content);
  updaters.push(paint);
  return { sel, file, note };
}

function textSection() {
  const D = TEXT_DEFAULTS;
  const font = fontPicker();
  const size = sizeProp((t) => t.size, (t, v) => { t.size = v; });
  const leading = sizeProp((t) => t.lineHeight, (t, v) => { t.lineHeight = v; });
  const tracking = sizeProp((t) => t.tracking, (t, v) => { t.tracking = v; });
  const strokeWidth = textProp((t) => (t.stroke || lastStroke).width, (t, v) => { t.stroke = { ...(t.stroke || lastStroke), width: v }; });
  const boxPad = textProp((t) => (t.box || lastBox).pad, (t, v) => { t.box = { ...(t.box || lastBox), pad: v }; });
  // Dims the colour and size of an effect that is switched off.
  const dimmed = (el, isOn) => { updaters.push(() => el.classList.toggle('fx-off', !textOf().some((c) => isOn(c.text)))); return el; };
  return section('text', 'Text', [
    h('div', { class: 'fx-row fx-stack' },
      h('label', { class: 'fx-name', for: 'fx-text-content', text: 'Source text' }), sourceText(), font.sel, font.file, font.note),
    row('Size', number({ id: 'fx-text-size', label: 'Font size', dec: 0, min: 4, max: 600, step: 0.5, commit: textDone, ...size }),
      sizeReset('fx-reset-size', 'Reset size', (t) => { t.size = D.size; })),
    row('Fill', colour({ id: 'fx-text-color', label: 'Text colour', fallback: () => D.color, commit: textDone, get: () => textOf().map((c) => c.text.color), set: textSet((t, hex) => { t.color = hex; }) }),
      textReset('fx-reset-fill', 'Reset text colour', (t) => { t.color = D.color; })),
    row('Alignment', choice({
      label: 'Alignment', commit: textDone,
      options: [
        { id: 'fx-text-align-left', value: 'left', icon: ICON.left, title: 'Align left' },
        { id: 'fx-text-align-center', value: 'center', icon: ICON.center, title: 'Align centre' },
        { id: 'fx-text-align-right', value: 'right', icon: ICON.right, title: 'Align right' },
      ],
      get: () => textOf().map((c) => c.text.align), set: textSet((t, v) => { t.align = v; }),
    }), textReset('fx-reset-align', 'Reset alignment', (t) => { t.align = D.align; })),
    row('Line spacing', number({ id: 'fx-text-leading', label: 'Line spacing, as a multiple of the font size', dec: 2, min: 0.5, max: 4, step: 0.01, nudge: 0.05, commit: textDone, ...leading }),
      sizeReset('fx-reset-leading', 'Reset line spacing', (t) => { t.lineHeight = D.lineHeight; })),
    row('Letter spacing', number({ id: 'fx-text-tracking', label: 'Letter spacing, in thousandths of the font size', dec: 0, min: -50, max: 400, nudge: 5, commit: textDone, ...tracking }),
      sizeReset('fx-reset-tracking', 'Reset letter spacing', (t) => { t.tracking = D.tracking; })),
    row('Stroke', [
      check({ id: 'fx-text-stroke', label: 'Outline the letters', commit: textDone, get: () => textOf().map((c) => !!c.text.stroke), set: textSet((t, on) => { t.stroke = on ? { ...lastStroke } : null; }) }),
      dimmed(colour({ id: 'fx-text-stroke-color', label: 'Outline colour', fallback: () => lastStroke.color, commit: textDone, get: () => textOf().map((c) => c.text.stroke && c.text.stroke.color), set: textSet((t, hex) => { t.stroke = { ...(t.stroke || lastStroke), color: hex }; }) }), (t) => t.stroke),
      dimmed(number({ id: 'fx-text-stroke-width', label: 'Outline width, pixels', min: 0, max: 60, step: 0.1, nudge: 0.5, commit: textDone, ...strokeWidth }), (t) => t.stroke),
    ], textReset('fx-reset-stroke', 'Remove the outline', (t) => { t.stroke = null; })),
    row('Shadow', check({ id: 'fx-text-shadow', label: 'Soft shadow under the letters', commit: textDone, get: () => textOf().map((c) => c.text.shadow), set: textSet((t, on) => { t.shadow = on; }) }),
      textReset('fx-reset-shadow', 'Remove the shadow', (t) => { t.shadow = false; })),
    row('Background', [
      check({ id: 'fx-text-box', label: 'Box behind the text', commit: textDone, get: () => textOf().map((c) => !!c.text.box), set: textSet((t, on) => { t.box = on ? { ...lastBox } : null; }) }),
      dimmed(colour({ id: 'fx-text-box-color', label: 'Box colour', fallback: () => lastBox.color, commit: textDone, get: () => textOf().map((c) => c.text.box && c.text.box.color), set: textSet((t, hex) => { t.box = { ...(t.box || lastBox), color: hex }; }) }), (t) => t.box),
      dimmed(number({ id: 'fx-text-box-pad', label: 'Box padding, pixels', dec: 0, min: 0, max: 200, step: 0.5, commit: textDone, ...boxPad }), (t) => t.box),
    ], textReset('fx-reset-box', 'Remove the background', (t) => { t.box = null; })),
  ], each(textOf, (c) => resize(c, (t) => Object.assign(t, { ...D, content: t.content, typewriter: t.typewriter }))), textDone);
}

function typewriterSection() {
  const secs = textProp((t) => t.typewriter, (t, v) => { t.typewriter = v; });
  const quick = (id, value) => ({ id, value, text: value ? String(value) : 'Off', title: value ? `Letters appear over ${value} seconds` : 'All the text shows at once' });
  const reset = (t) => { t.typewriter = 0; };
  return section('typewriter', 'Typewriter', [
    row('Duration', number({
      id: 'fx-tw', label: 'Seconds the letters take to appear', dec: 2, min: 0, max: 30, step: 0.01, nudge: 0.1, commit: textDone,
      show: (v) => (v > 0 ? fixed(v, 2) + ' s' : 'Off'), ...secs,
    }), textReset('fx-reset-tw', 'Switch the typewriter off', reset)),
    row('', [choice({
      label: 'Typewriter duration', commit: textDone,
      options: [quick('fx-tw-off', 0), quick('fx-tw-04', 0.4), quick('fx-tw-08', 0.8), quick('fx-tw-12', 1.2)],
      get: () => textOf().map((c) => c.text.typewriter), set: textSet((t, v) => { t.typewriter = v; }),
    }), h('span', { class: 'fx-unit', text: 's' })], null, 'fx-sub'),
  ], each(textOf, (c) => reset(c.text)), textDone);
}

// ---------- always: timing, enabled, link, replace ----------
function clipSection() {
  const clips = () => picked().clips;
  const start = () => Math.min(...clips().map((c) => c.start));
  const end = () => Math.max(...clips().map(clipEnd));
  const link = h('button', { type: 'button', id: 'fx-link', class: 'fx-btn', onclick: () => run('clip.link') });
  const replace = h('button', { type: 'button', id: 'fx-replace', class: 'fx-btn', text: 'Replace with clip from bin', onclick: () => run('clip.replace') });
  const actions = h('div', { class: 'fx-actions' }, link, replace);
  updaters.push(() => {
    const list = clips();
    const linked = list.some((c) => c.linkId);
    link.hidden = !linked && list.length < 2;
    setText(link, linked ? 'Unlink' : 'Link');
    link.title = (linked ? 'Let these clips move separately' : 'Make these clips move together') + ` (${keyText('clip.link')})`;
    // Text has no footage to swap.
    replace.hidden = !list.some((c) => c.mediaId);
    const bin = mediaById(state.binSel);
    replace.disabled = !bin;
    replace.title = bin ? `Swap in “${bin.name}”, keeping each clip's place and length` : 'Select a file in the Project panel first';
    actions.hidden = link.hidden && replace.hidden;
  });
  return section('clip', 'Clip', [
    row('Start', readout('fx-time-start', 'Where the selection starts in the sequence', () => tc(start()))),
    row('End', readout('fx-time-end', 'Where the selection ends in the sequence', () => tc(end()))),
    row('Duration', readout('fx-time-dur', 'Length of the selection', () => tc(end() - start()))),
    row('Source in', readout('fx-time-in', 'Where in its file the clip starts', () => (allSame(clips().map((c) => c.in)) ? tc(clips()[0].in) : '—'))),
    row('Enabled', check({ id: 'fx-enabled', label: `Show and play this clip (${keyText('clip.enable')})`, get: () => clips().map((c) => c.enabled !== false), set: each(clips, (c, on) => { c.enabled = on; }) })),
    actions,
  ]);
}

// ---------- nothing selected: the sequence ----------
const SIZES = [
  ['1920x1080', '1920 × 1080 · 16:9 wide'],
  ['3840x2160', '3840 × 2160 · 16:9 4K'],
  ['1280x720', '1280 × 720 · 16:9 wide'],
  ['1080x1920', '1080 × 1920 · 9:16 vertical'],
  ['1080x1350', '1080 × 1350 · 4:5 portrait'],
  ['1080x1080', '1080 × 1080 · 1:1 square'],
];

function sequenceView() {
  const CUSTOM = 'custom';
  const size = h('select', { id: 'fx-seq-size', class: 'fx-select', title: 'Frame size', 'aria-label': 'Frame size' },
    SIZES.map(([value, text]) => h('option', { value, text })), h('option', { value: CUSTOM, text: 'Custom' }));
  size.addEventListener('change', () => {
    if (size.value === CUSTOM) return;
    const [width, height] = size.value.split('x').map(Number);
    A.setSequence({ width, height });
  });
  const rate = h('select', { id: 'fx-seq-fps', class: 'fx-select', title: 'Frame rate', 'aria-label': 'Frame rate' },
    [24, 25, 30, 50, 60].map((f) => h('option', { value: String(f), text: `${f} frames per second` })));
  rate.addEventListener('change', () => A.setSequence({ fps: Number(rate.value) }));
  updaters.push(() => {
    const key = `${seq().width}x${seq().height}`;
    const value = SIZES.some(([v]) => v === key) ? key : CUSTOM;
    if (size.value !== value) size.value = value;
    if (rate.value !== String(seq().fps)) rate.value = String(seq().fps);
  });
  // The frame changes size when the number is let go, not while it is dragged: the monitor is refitted once.
  const side = (id, label, key) => {
    let pending = null;
    return number({
      id, label, dec: 0, min: 16, max: 4096, step: 2, nudge: 2,
      get: () => [pending ?? seq()[key]], set: ([v]) => { pending = v; },
      live: refresh,
      commit: () => { const v = pending; pending = null; if (v !== null && v !== seq()[key]) A.setSequence({ [key]: v }); else refresh(); },
      cancel: () => { pending = null; refresh(); },
    });
  };
  return [
    h('div', { class: 'fx-head' }, h('span', { id: 'fx-clip-name', class: 'fx-clip-name fx-none', text: '(no clip selected)' })),
    section('sequence', 'Sequence', [
      row('Frame size', size),
      row('Width, height', [side('fx-seq-w', 'Frame width, pixels', 'width'), side('fx-seq-h', 'Frame height, pixels', 'height')]),
      row('Frame rate', rate),
      row('Length', readout('fx-seq-length', 'Length of the sequence', () => tc(seqDuration()))),
      row('Clips', readout('fx-seq-clips', 'Clips on the timeline', () => String(state.project.clips.length))),
    ]),
  ];
}
