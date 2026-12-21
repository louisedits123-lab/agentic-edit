// Project panel: every file in the project plus the sequence, as a sortable list or a grid of thumbnails.
// It also says plainly which files are offline or only preview copies, next to the one button that fixes it.
//
// Rows and cards are built once per item and patched in place: a `project` or `media` event only touches
// the cells whose value changed, and a selection change flips two attributes.

import { state, on, emit, commit, mediaById, trackById, seqDuration, tc } from './store.js';
import { rt, isPreviewCopy, exportBlob, loadMB } from './media.js';
import { placedLength } from './edits.js';
import { icons } from './icons.js';
import { binDragOver, binDrop, binDragEnd, setSelection } from './timeline.js';
import { A } from './actions.js';
import { run, keyText } from './commands.js';
import { h, toast, showMenu } from './ui.js';

const svg = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ico = {
  video: icons.film, audio: icons.wave, image: icons.image,
  sequence: svg('<rect x="3" y="4.5" width="11" height="4" rx="1"/><rect x="8" y="10" width="13" height="4" rx="1"/><rect x="3" y="15.5" width="8" height="4" rx="1"/>'),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>'),
  list: svg('<path d="M4 6h.5M9 6h11M4 12h.5M9 12h11M4 18h.5M9 18h11"/>'),
  grid: svg('<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1"/>'),
  import: svg('<path d="M12 3.5v10.5"/><path d="m7.5 9.5 4.5 4.5 4.5-4.5"/><path d="M4 16v3a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19v-3"/>'),
  newItem: svg('<path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z"/><path d="M13.5 3.5V9H19"/>'),
  trash: svg('<path d="M4.5 7h15"/><path d="M9.5 7V4.5h5V7"/><path d="m6.5 7 1 12.5h9l1-12.5"/><path d="M10 11v5M14 11v5"/>'),
  warn: svg('<path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17.2v.1"/>'),
  copies: svg('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>'),
};

const SEQ = '#sequence';   // id of the sequence item in this panel; not a media id
const NIL = '—';           // shown where an item has no value for a column
const ROW_H = 24;

const STATUS = {
  online: { text: 'Online', tip: 'The file is in this page and plays.' },
  offline: { text: 'Offline', tip: 'The file is not in this page. Add it from your computer, or use Locate.' },
  proxy: { text: 'Preview copy', tip: 'A small copy for smooth playback. Attach the original to export in full quality.' },
  loading: { text: 'Loading', tip: 'Still reading this file.' },
  error: { text: "Can't play here", tip: 'This browser cannot play this file.' },
};
const STATUS_ORDER = ['offline', 'error', 'proxy', 'loading', 'online'];   // sorting by status puts trouble first

const LABELS = [
  ['Violet', '#9a6fe8'], ['Blue', '#4f8fe6'], ['Teal', '#2fa3a0'], ['Green', '#5fa55a'],
  ['Yellow', '#d9b13b'], ['Orange', '#e0823d'], ['Rose', '#d95f8f'],
];

// The Name column follows the panel width until the person drags it; Used takes any spare room.
const COLS = [
  { key: 'label', title: 'Label', w: 22 },
  { key: 'name', title: 'Name', min: 90 },
  { key: 'status', title: 'Status', w: 108, min: 60 },
  { key: 'fps', title: 'Frame rate', w: 88, min: 50 },
  { key: 'dur', title: 'Media duration', w: 124, min: 60 },
  { key: 'info', title: 'Video info', w: 100, min: 60 },
  { key: 'used', title: 'Used', w: 72, min: 50 },
];
const NAME_AUTO = 'clamp(120px, 100cqw - 196px, 240px)';   // leaves Status and the Locate button in view
const ACT_W = 64;                                           // room at the end of a row for Locate
const MAX_COL = 640;
const ICON_MIN = 72, ICON_MAX = 220;

const PREFS_KEY = 'cutroom.projectPanel.v1';
const prefs = { view: 'list', sort: 'name', desc: false, icon: 112, widths: {}, help: { offline: false, copies: true } };

const recs = new Map();   // item id -> { id, n, d (what is shown), row, card }
const ui = {};            // elements built once in build()
let recCount = 0;
let query = '';
let visible = [];         // ids in display order, after the search filter
let seqPicked = false;    // the sequence item is selected (state.binSel only holds media ids)
let selEl = null;         // element currently painted as selected
let ownSel = false;       // a `binsel` this panel is emitting itself
let syncRaf = 0;

export function initProject(root) {
  loadPrefs();
  build(root);
  on('project', scheduleSync);
  on('media', scheduleSync);
  on('binsel', () => {
    if (state.binSel != null) seqPicked = false;
    paintSel();
    // Chosen elsewhere (say, from the timeline): bring it into view, even if the search was hiding it.
    // A click in this panel must not move the rows under the pointer.
    if (ownSel || !selEl) return;
    if (selEl.hidden) setQuery('');
    reveal(selEl);
  });
  // Shift+1 makes this the active panel: give it the keyboard too. A click does the same but puts the
  // focus where it landed, which happens just after this event, so wait and see before stepping in.
  on('focus', () => setTimeout(() => {
    if (state.focus === 'project' && !root.contains(document.activeElement)) scroller().focus({ preventScroll: true });
  }));
}

function loadPrefs() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(PREFS_KEY)); } catch { /* storage is off */ }
  if (!saved || typeof saved !== 'object') return;
  if (saved.view === 'list' || saved.view === 'icon') prefs.view = saved.view;
  if (COLS.some((c) => c.key === saved.sort)) prefs.sort = saved.sort;
  prefs.desc = !!saved.desc;
  if (saved.icon >= ICON_MIN && saved.icon <= ICON_MAX) prefs.icon = saved.icon;
  for (const c of COLS) if (c.min && saved.widths && saved.widths[c.key] >= c.min) prefs.widths[c.key] = Math.min(MAX_COL, saved.widths[c.key]);
  for (const k of Object.keys(prefs.help)) if (saved.help && typeof saved.help[k] === 'boolean') prefs.help[k] = saved.help[k];
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* storage is off */ }
}

const scroller = () => (prefs.view === 'list' ? ui.list : ui.icons);
const part = () => (prefs.view === 'list' ? 'row' : 'card');
const selId = () => (seqPicked ? SEQ : state.binSel);

// ---------- build (once) ----------
function build(root) {
  ui.search = h('input', { type: 'text', id: 'proj-search', role: 'searchbox', placeholder: 'Search', autocomplete: 'off', title: 'Show only items whose name contains this', 'aria-label': 'Search the project by name' });
  ui.clear = h('button', { type: 'button', id: 'proj-search-clear', class: 'proj-clear', title: 'Clear search', 'aria-label': 'Clear search', html: icons.x, hidden: true, onclick: () => { setQuery(''); ui.search.focus(); } });
  ui.count = h('span', { id: 'proj-count', class: 'proj-count', title: 'Media files in this project', 'aria-live': 'polite' });
  ui.search.spellcheck = false;
  ui.search.addEventListener('input', () => setQuery(ui.search.value));
  ui.search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery(''); }
    else if (e.key === 'Enter' || e.key === 'ArrowDown') {
      // Straight from typing to the results.
      e.preventDefault(); e.stopPropagation();
      scroller().focus({ preventScroll: true });
      if (!visible.includes(selId()) && visible.length) select(visible[0]);
    }
  });

  ui.offline = strip({
    kind: 'offline', icon: ico.warn, primary: true, why: 'What does offline mean?',
    actionTip: 'Opens the file picker. Files with matching names link up on their own.',
    help: 'The timeline has a place for these files but the files themselves are not in this page. '
      + 'Add them from your computer and they drop into place; if a file has a different name now, use Locate on its row.',
  });
  ui.copies = strip({
    kind: 'copies', icon: ico.copies, why: 'What is a preview copy?',
    actionTip: 'Opens the file picker. Choose the full-size files with the same names.',
    help: 'Playback uses the light copies; export uses the originals once attached.',
  });

  ui.head = h('div', { class: 'proj-head', role: 'row' }, COLS.map(headCell), h('div', { class: 'proj-h', role: 'columnheader', 'aria-label': 'Fix' }));
  ui.rows = h('div', { class: 'proj-rows', role: 'rowgroup' });
  ui.list = h('div', { class: 'proj-list', id: 'proj-list', role: 'grid', tabIndex: 0, 'aria-label': 'Project items, list view' },
    h('div', { class: 'proj-table', role: 'presentation' }, ui.head, ui.rows));
  ui.icons = h('div', { class: 'proj-icons', id: 'proj-icons', role: 'listbox', tabIndex: 0, 'aria-label': 'Project items, icon view' });
  ui.none = h('div', { class: 'proj-none', id: 'proj-none', hidden: true },
    h('span', { text: 'No item has that in its name.' }),
    h('button', { type: 'button', class: 'proj-btn', id: 'proj-none-clear', title: 'Show every item again', text: 'Clear search', onclick: () => { setQuery(''); scroller().focus({ preventScroll: true }); } }));
  ui.view = h('div', { class: 'proj-view' }, ui.list, ui.icons, ui.none);

  ui.empty = h('div', { class: 'proj-empty', id: 'proj-empty', hidden: true },
    h('span', { class: 'proj-empty-ico', html: ico.import }),
    h('strong', { text: 'Import media to start' }),
    h('button', { type: 'button', class: 'proj-btn primary', id: 'proj-empty-import', title: importTitle(), text: 'Import', onclick: () => run('file.import') }),
    h('span', { text: 'or drop files anywhere' }));

  const viewBtn = (view, icon, label) => h('button', {
    type: 'button', class: 'proj-tool', id: 'proj-view-' + view, 'data-view': view, title: label, 'aria-label': label, html: icon, onclick: () => setView(view),
  });
  ui.viewBtns = [viewBtn('list', ico.list, 'List view'), viewBtn('icon', ico.grid, 'Icon view')];
  ui.size = h('input', { type: 'range', id: 'proj-size', class: 'proj-size', min: String(ICON_MIN), max: String(ICON_MAX), step: '4', value: String(prefs.icon), title: 'Thumbnail size', 'aria-label': 'Thumbnail size' });
  ui.size.addEventListener('input', () => { prefs.icon = Number(ui.size.value); ui.icons.style.setProperty('--proj-icon', prefs.icon + 'px'); });
  ui.size.addEventListener('change', savePrefs);
  // The arrow keys belong to the slider while it has focus, not to the playhead.
  ui.size.addEventListener('keydown', (e) => { if (/^(Arrow|Home|End|Page)/.test(e.key)) e.stopPropagation(); });
  ui.newItem = h('button', { type: 'button', class: 'proj-btn', id: 'proj-new', title: 'New item', 'aria-label': 'New item', 'aria-haspopup': 'menu', html: ico.newItem + '<span>New item</span>' });
  ui.newItem.addEventListener('click', () => {
    const r = ui.newItem.getBoundingClientRect();
    openMenu(r.left, r.top - 46, [{ label: 'Text layer', kbd: keyText('text.new'), action: () => run('text.new') }], ui.newItem);
  });
  ui.del = h('button', { type: 'button', class: 'proj-tool', id: 'proj-delete', title: 'Remove the selected file from the project', 'aria-label': 'Remove the selected file from the project', html: ico.trash, disabled: true, onclick: removeSelected });
  const bar = h('div', { class: 'proj-bar', role: 'toolbar', 'aria-label': 'Project panel' },
    ui.viewBtns, ui.size, h('span', { class: 'proj-fill' }),
    h('button', { type: 'button', class: 'proj-btn', id: 'proj-import', title: importTitle(), 'aria-label': 'Import', html: ico.import + '<span>Import</span>', onclick: () => run('file.import') }),
    ui.newItem, ui.del);

  ui.file = h('input', { type: 'file', id: 'proj-file', hidden: true });
  root.append(h('div', { class: 'proj' },
    h('div', { class: 'proj-top' },
      h('label', { class: 'proj-search' }, h('span', { class: 'proj-search-ico', html: ico.search }), ui.search, ui.clear),
      ui.count),
    ui.offline.el, ui.copies.el, ui.view, ui.empty, bar, ui.file));

  for (const box of [ui.list, ui.icons]) {
    box.addEventListener('pointerdown', onPointerDown);
    box.addEventListener('dblclick', (e) => { const el = itemAt(e); if (el && !e.target.closest('[data-act]')) openItem(el.dataset.id); });
    box.addEventListener('click', (e) => { if (e.target.closest('[data-act="locate"]')) { locate(itemAt(e).dataset.id); box.focus({ preventScroll: true }); } });
    box.addEventListener('contextmenu', onContextMenu);
    box.addEventListener('keydown', onKey);
  }
  ui.head.addEventListener('click', (e) => { const b = e.target.closest('.proj-th'); if (b) sortBy(b.dataset.sort); });
  ui.head.addEventListener('keydown', onHeadKey);
  ui.head.addEventListener('pointerdown', startResize);
  ui.head.addEventListener('dblclick', (e) => {
    const grip = e.target.closest('.proj-grip');
    if (grip) { delete prefs.widths[grip.dataset.col]; applyCols(); savePrefs(); }
  });

  // A click on the panel's bare areas keeps the keyboard in the list instead of dropping it on the page.
  const panel = root.closest('.panel') || root;
  panel.addEventListener('mousedown', (e) => {
    if (e.target.closest('button, input, label, [tabindex]')) return;
    e.preventDefault();
    scroller().focus({ preventScroll: true });
  });
  root.addEventListener('focusin', () => { if (state.focus !== 'project') A.focusPanel('project'); });

  applyCols();
  ui.icons.style.setProperty('--proj-icon', prefs.icon + 'px');
  paintSort();
  paintView();
}

const importTitle = () => 'Import media' + (keyText('file.import') ? ` (${keyText('file.import')})` : '');

// One status strip: a count, the button that fixes it, and a plain explanation that the "?" button
// (named `why`) folds away; the panel remembers which explanations are open. The count and the button
// text are set by paintStrips. The middle words of the count drop out when the panel is narrow.
function strip({ kind, icon, primary, actionTip, help, why }) {
  const s = { n: 0, count: h('span'), mid: h('span', { class: 'proj-strip-mid' }), tail: h('span') };
  s.button = h('button', { type: 'button', class: 'proj-btn' + (primary ? ' primary' : ''), id: `proj-${kind}-fix`, title: actionTip, onclick: () => run('file.link') });
  const note = h('p', { class: 'proj-strip-note', id: `proj-${kind}-help`, text: help, hidden: !prefs.help[kind] });
  const more = h('button', {
    type: 'button', class: 'proj-help', id: `proj-${kind}-why`, title: why, 'aria-label': why,
    'aria-expanded': String(prefs.help[kind]), 'aria-controls': note.id, text: '?',
    onclick: () => {
      prefs.help[kind] = note.hidden;
      note.hidden = !note.hidden;
      more.setAttribute('aria-expanded', String(prefs.help[kind]));
      savePrefs();
    },
  });
  s.el = h('div', { class: 'proj-strip', id: `proj-strip-${kind}`, 'data-kind': kind, role: 'status', hidden: true },
    h('div', { class: 'proj-strip-row' },
      h('span', { class: 'proj-strip-ico', html: icon }), h('span', { class: 'proj-strip-text' }, s.count, s.mid, s.tail), s.button, more),
    note);
  return s;
}

function headCell(col) {
  const sortTip = col.key === 'label' ? 'Sort by label colour' : `Sort by ${col.title.toLowerCase()}`;
  return h('div', { class: 'proj-h proj-c-' + col.key, role: 'columnheader', 'data-col': col.key, 'aria-sort': 'none' },
    h('button', {
      type: 'button', class: 'proj-th', 'data-sort': col.key, 'aria-label': col.title,
      title: sortTip + (col.min ? '. Shift+Left or Right changes the column width' : ''),
    }, col.key === 'label' ? h('i', { class: 'proj-chip' }) : h('span', { text: col.title }), h('i', { class: 'proj-arrow' })),
    col.min ? h('span', { class: 'proj-grip', 'data-col': col.key, title: 'Drag to change the column width. Double-click to reset it' }) : null);
}

// ---------- what each item shows ----------
function countUses(p) {
  const audio = new Set(p.tracks.filter((t) => t.kind === 'audio').map((t) => t.id));
  const uses = new Map();
  for (const c of p.clips) {
    if (!c.mediaId) continue;
    let u = uses.get(c.mediaId);
    if (!u) uses.set(c.mediaId, (u = { v: 0, a: 0 }));
    if (audio.has(c.trackId)) u.a++; else u.v++;
  }
  return uses;
}

function describeMedia(m, uses) {
  const r = rt.get(m.id);
  // No runtime entry yet means the page is still looking for the file, not that it is offline.
  const status = !r || r.status === 'loading' ? 'loading' : r.status === 'missing' ? 'offline'
    : r.status === 'error' ? 'error' : isPreviewCopy(m) ? 'proxy' : 'online';
  const still = m.kind === 'image';
  const length = !still && m.duration > 0 ? tc(m.duration) : NIL;
  const u = uses.get(m.id);
  const used = u ? u.v + u.a : 0;
  const rate = rates.get(m.id);
  return {
    id: m.id, kind: m.kind, name: m.name, label: m.label || '', status,
    tip: status === 'error' && r.note ? r.note : STATUS[status].tip,
    seconds: still ? 0 : m.duration, dur: length, cardDur: still ? tc(placedLength(m)) : length,
    pixels: m.width * m.height, info: m.width && m.height ? `${m.width} × ${m.height}` : NIL,
    rate: rate ? rate.value : 0, fps: rate ? rate.text : NIL,
    used, usedText: used ? `${used} clip${used === 1 ? '' : 's'}` : NIL,
    usedTip: used ? `On the timeline: ${u.v} on video tracks, ${u.a} on audio tracks.` : 'Not on the timeline.',
    thumb: (r && r.thumb) || '',
  };
}

function describeSequence(p) {
  const { width, height, fps } = p.seq;
  const length = tc(seqDuration());
  return {
    id: SEQ, kind: 'sequence', name: p.name, label: '', status: '', tip: '',
    seconds: seqDuration(), dur: length, cardDur: length, pixels: width * height, info: `${width} × ${height}`,
    rate: fps, fps: fps.toFixed(2) + ' fps', used: 0, usedText: '', usedTip: '', thumb: '',
  };
}

// ---------- sync: patch what changed ----------
// Media events arrive in bursts while files load; one pass per frame is enough.
function scheduleSync() {
  if (!syncRaf) syncRaf = requestAnimationFrame(() => { syncRaf = 0; sync(); });
}

function sync() {
  const p = state.project;
  if (!p) return;
  const uses = countUses(p);
  const seen = new Set();
  for (const d of [describeSequence(p), ...p.media.map((m) => describeMedia(m, uses))]) {
    let rec = recs.get(d.id);
    if (!rec) recs.set(d.id, (rec = { id: d.id, n: ++recCount, d: null, row: null, card: null }));
    const old = rec.d;
    rec.d = d;
    if (rec.row) paintRow(rec.row, d, old);
    if (rec.card) paintCard(rec.card, d, old);
    seen.add(d.id);
  }
  for (const [id, rec] of recs) {
    if (seen.has(id)) continue;
    if (rec.row) rec.row.el.remove();
    if (rec.card) rec.card.el.remove();
    recs.delete(id);
    rates.delete(id);
  }
  layout();
  paintStrips();
  paintSel();
  readRates();
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const sortValue = {
  label: (d) => d.label || '~' + d.kind,
  name: () => 0,
  status: (d) => STATUS_ORDER.indexOf(d.status),
  fps: (d) => d.rate,
  dur: (d) => d.seconds,
  info: (d) => d.pixels,
  used: (d) => d.used,
};
function compare(a, b) {
  const va = sortValue[prefs.sort](a.d), vb = sortValue[prefs.sort](b.d);
  const primary = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
  return (prefs.desc ? -1 : 1) * (primary || collator.compare(a.d.name, b.d.name));
}

// Puts the active view's items in order and applies the search. Elements are only moved when their
// place changed, so a new status or a new file does not disturb the rest.
function layout() {
  if (!recs.size) return;   // nothing loaded yet
  const key = part();
  const host = key === 'row' ? ui.rows : ui.icons;
  const media = [...recs.values()].filter((rec) => rec.id !== SEQ).sort(compare);
  const order = [recs.get(SEQ), ...media];   // the sequence always comes first
  const q = query.trim().toLowerCase();
  let next = host.firstElementChild;
  let shown = 0;
  visible = [];
  for (const rec of order) {
    if (!rec[key]) rec[key] = key === 'row' ? buildRow(rec) : buildCard(rec);
    const el = rec[key].el;
    if (el === next) next = next.nextElementSibling; else host.insertBefore(el, next);
    const hit = !q || rec.d.name.toLowerCase().includes(q);
    setHidden(el, !hit);
    if (!hit) continue;
    visible.push(rec.id);
    if (rec.id !== SEQ) shown++;
  }
  const total = media.length;
  setText(ui.count, q ? `${shown} of ${total}` : `${total} item${total === 1 ? '' : 's'}`);
  // With no media there is nothing to list: show the way in instead.
  setHidden(ui.view, !total);
  setHidden(ui.empty, !!total);
  setHidden(ui.none, !total || visible.length > 0);
}

// Writing the same value again would still count as a change to the page, so both check first.
const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const setHidden = (el, hidden) => { if (el.hidden !== hidden) el.hidden = hidden; };

function paintStrips() {
  let off = 0, copies = 0;
  for (const rec of recs.values()) {
    if (rec.d.status === 'offline') off++;
    else if (rec.d.status === 'proxy') copies++;
  }
  paintStrip(ui.offline, off, off === 1 ? ' file' : ' files', ' offline', 'Add missing files');
  paintStrip(ui.copies, copies, copies === 1 ? ' file is a' : ' files are', copies === 1 ? ' preview copy' : ' preview copies', copies === 1 ? 'Attach original' : 'Attach originals');
}
function paintStrip(s, n, mid, tail, action) {
  if (s.n === n) return;
  s.n = n;
  s.el.hidden = !n;
  s.count.textContent = String(n);
  s.mid.textContent = mid;
  s.tail.textContent = tail;
  s.button.textContent = action;
}

// ---------- rows and cards ----------
const changed = (d, old, k) => !old || old[k] !== d[k];
// An item's own label colour wins over the colour of its kind (set in the stylesheet).
function paintChip(el, label) {
  if (label) el.style.setProperty('--chip', label); else el.style.removeProperty('--chip');
}

function buildRow(rec) {
  const cell = (key, ...kids) => h('span', { class: 'proj-c proj-c-' + key, role: 'gridcell' }, kids);
  const row = { icon: h('span', { class: 'proj-ico' }), name: h('span', { class: 'proj-name' }), tag: h('span', { class: 'proj-tag' }), locate: null };
  for (const k of ['fps', 'dur', 'info', 'used', 'act']) row[k] = cell(k);
  row.el = h('div', { class: 'proj-row', role: 'row', id: 'proj-row-' + rec.n, 'data-id': rec.id, 'aria-selected': 'false' },
    cell('label', h('i', { class: 'proj-chip' })), cell('name', row.icon, row.name), cell('status', row.tag), row.fps, row.dur, row.info, row.used, row.act);
  paintRow(row, rec.d, null);
  return row;
}
function paintRow(row, d, old) {
  if (changed(d, old, 'kind')) { row.el.dataset.kind = d.kind; row.icon.innerHTML = ico[d.kind]; }
  if (changed(d, old, 'name')) { row.name.textContent = d.name; row.name.title = d.name; }
  if (changed(d, old, 'label')) paintChip(row.el, d.label);
  if (changed(d, old, 'status')) {
    row.el.dataset.status = d.status;
    row.tag.textContent = d.status ? STATUS[d.status].text : '';
    // An offline row carries its own fix at its right end.
    if (d.status === 'offline' && !row.locate) {
      row.locate = h('button', { type: 'button', class: 'proj-locate', 'data-act': 'locate', tabIndex: -1, title: 'Choose the file for this item, whatever it is called now', text: 'Locate' });
      row.act.append(row.locate);
    } else if (d.status !== 'offline' && row.locate) { row.locate.remove(); row.locate = null; }
  }
  if (changed(d, old, 'tip')) row.tag.title = d.tip;
  for (const k of ['fps', 'dur', 'info']) if (changed(d, old, k)) setCell(row[k], d[k]);
  if (changed(d, old, 'usedText')) setCell(row.used, d.usedText);
  if (changed(d, old, 'usedTip')) row.used.title = d.usedTip;
}
function setCell(cell, text) {
  cell.textContent = text;
  cell.classList.toggle('proj-nil', text === NIL);   // a dash for "nothing to show" is drawn dimmer
}

function buildCard(rec) {
  const card = { img: null, badge: h('span', { class: 'proj-badge' }), name: h('div', { class: 'proj-card-name' }), dur: h('div', { class: 'proj-card-dur' }) };
  card.blank = h('span', { class: 'proj-blank' });
  card.thumb = h('div', { class: 'proj-thumb' }, card.blank, card.badge);
  card.el = h('div', { class: 'proj-card', role: 'option', id: 'proj-card-' + rec.n, 'data-id': rec.id, 'aria-selected': 'false' }, card.thumb, card.name, card.dur);
  paintCard(card, rec.d, null);
  return card;
}
function paintCard(card, d, old) {
  if (changed(d, old, 'kind')) { card.el.dataset.kind = d.kind; card.blank.innerHTML = ico[d.kind]; }
  if (changed(d, old, 'name')) { card.name.textContent = d.name; card.el.title = d.name; }
  if (changed(d, old, 'label')) paintChip(card.el, d.label);
  if (changed(d, old, 'status')) {
    card.el.dataset.status = d.status;
    card.badge.textContent = d.status && d.status !== 'online' ? STATUS[d.status].text : '';
  }
  if (changed(d, old, 'cardDur')) card.dur.textContent = d.cardDur;
  // Thumbnails are data URLs: the picture is only touched when it is a different one.
  if (changed(d, old, 'thumb')) {
    if (d.thumb && !card.img) {
      card.img = h('img', { alt: '', decoding: 'async' });
      card.img.draggable = false;   // a drag is ours: it carries the file to the timeline
      card.thumb.prepend(card.img);
    }
    if (d.thumb) card.img.src = d.thumb;
    else if (card.img) { card.img.remove(); card.img = null; }
  }
}

// ---------- selection ----------
function setSel(id) {
  if (id === selId()) return;
  seqPicked = id === SEQ;
  const mediaId = seqPicked ? null : id;
  if (state.binSel === mediaId) { paintSel(); return; }
  state.binSel = mediaId;
  ownSel = true;
  emit('binsel');
  ownSel = false;
}
function select(id) {
  setSel(id);
  if (selEl) reveal(selEl);
}
function paintSel() {
  const rec = recs.get(selId());
  const el = (rec && rec[part()] && rec[part()].el) || null;
  if (el !== selEl) {
    if (selEl) selEl.setAttribute('aria-selected', 'false');
    if (el) el.setAttribute('aria-selected', 'true');
    selEl = el;
    if (el) scroller().setAttribute('aria-activedescendant', el.id); else scroller().removeAttribute('aria-activedescendant');
  }
  const none = !mediaById(state.binSel);
  if (ui.del.disabled !== none) ui.del.disabled = none;
}
// Scrolls up or down only, so stepping through rows never shifts the columns sideways.
function reveal(el) {
  if (el.hidden) return;
  const box = scroller();
  const head = prefs.view === 'list' ? ROW_H : 0;
  const top = el.offsetTop, bottom = top + el.offsetHeight;
  if (top - head < box.scrollTop) box.scrollTop = top - head;
  else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight;
}

// ---------- views, sorting, search, columns ----------
function setView(view) {
  if (view === prefs.view) return;
  const hadFocus = scroller().contains(document.activeElement);
  scroller().removeAttribute('aria-activedescendant');
  prefs.view = view;
  savePrefs();
  paintView();
  layout();
  paintSel();
  if (selEl) reveal(selEl);
  if (hadFocus) scroller().focus({ preventScroll: true });
}
function paintView() {
  ui.list.hidden = prefs.view !== 'list';
  ui.icons.hidden = prefs.view !== 'icon';
  ui.size.hidden = prefs.view !== 'icon';
  for (const b of ui.viewBtns) b.setAttribute('aria-pressed', String(b.dataset.view === prefs.view));
}

function sortBy(key) {
  prefs.desc = prefs.sort === key ? !prefs.desc : false;
  prefs.sort = key;
  savePrefs();
  paintSort();
  layout();
}
function paintSort() {
  for (const cell of ui.head.querySelectorAll('[data-col]')) {
    cell.setAttribute('aria-sort', cell.dataset.col !== prefs.sort ? 'none' : prefs.desc ? 'descending' : 'ascending');
  }
}

function setQuery(text) {
  query = text;
  if (ui.search.value !== text) ui.search.value = text;
  ui.clear.hidden = !text;
  layout();
}

function applyCols() {
  const tracks = COLS.map((c) => {
    const w = prefs.widths[c.key] || c.w;
    if (c.key === 'used') return `minmax(${w}px, 1fr)`;
    return w ? w + 'px' : NAME_AUTO;
  });
  ui.list.style.setProperty('--proj-cols', `${tracks.join(' ')} ${ACT_W}px`);
}
function setWidth(key, px) {
  const col = COLS.find((c) => c.key === key);
  prefs.widths[key] = Math.round(Math.max(col.min, Math.min(MAX_COL, px)));
  applyCols();
}
function startResize(e) {
  const grip = e.target.closest('.proj-grip');
  if (!grip || e.button !== 0) return;
  e.preventDefault();
  const key = grip.dataset.col;
  const from = grip.parentNode.offsetWidth - e.clientX;
  grip.setPointerCapture(e.pointerId);
  const move = (ev) => setWidth(key, from + ev.clientX);
  const done = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', done);
    grip.removeEventListener('pointercancel', done);
    savePrefs();
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', done);
  grip.addEventListener('pointercancel', done);
}
function onHeadKey(e) {
  const b = e.target.closest('.proj-th');
  const step = e.shiftKey && { ArrowLeft: -16, ArrowRight: 16 }[e.key];
  if (!b || !step || !COLS.find((c) => c.key === b.dataset.sort).min) return;
  e.preventDefault(); e.stopPropagation();
  setWidth(b.dataset.sort, b.parentNode.offsetWidth + step);
  savePrefs();
}

// ---------- pointer: select, open, drag to the timeline ----------
const itemAt = (e) => e.target.closest('[data-id]');
let press = null;   // a pointer held down on a media item: { id, x0, y0, pointerId, ghost, over }

function onPointerDown(e) {
  if (e.button !== 0 || e.target.closest('[data-act]')) return;
  const el = itemAt(e);
  if (!el) {
    // Bare space below the items clears the selection; the column headers and the scrollbars do not.
    const box = e.currentTarget, r = box.getBoundingClientRect();
    const onBar = e.clientX >= r.left + box.clientLeft + box.clientWidth || e.clientY >= r.top + box.clientTop + box.clientHeight;
    if (!onBar && !e.target.closest('.proj-head')) setSel(null);
    return;
  }
  setSel(el.dataset.id);
  if (el.dataset.id === SEQ) return;   // the sequence cannot go inside itself
  press = { id: el.dataset.id, x0: e.clientX, y0: e.clientY, pointerId: e.pointerId, ghost: null, over: false };
  // Listening on the window, not capturing the pointer, keeps click and double-click landing on the item.
  window.addEventListener('pointermove', onPressMove);
  window.addEventListener('pointerup', onPressEnd);
  window.addEventListener('pointercancel', onPressEnd);
}

function whyNotReady(m) {
  const r = rt.get(m.id);
  if (r && r.status === 'ready') return '';
  if (!r || r.status === 'loading') return 'Still loading this file.';
  if (r.status === 'error') return r.note || 'This file cannot be played here.';
  return 'This file is offline. Use Locate on its row, then drag it in.';
}

function onPressMove(e) {
  if (!press || e.pointerId !== press.pointerId) return;
  const m = mediaById(press.id);
  if (!m) { endPress(); return; }
  if (!press.ghost) {
    if (Math.hypot(e.clientX - press.x0, e.clientY - press.y0) < 5) return;
    const why = whyNotReady(m);
    if (why) { toast(why); endPress(); return; }
    press.ghost = h('div', { class: 'proj-ghost', 'data-kind': m.kind, text: m.name });
    document.body.append(press.ghost);
    window.addEventListener('keydown', onPressKey, true);
  }
  press.ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 10}px)`;
  press.over = binDragOver(e.clientX, e.clientY, m);
  press.ghost.classList.toggle('over', press.over);   // over a track the timeline shows where it lands
}
function onPressEnd(e) {
  if (!press || e.pointerId !== press.pointerId) return;
  const m = mediaById(press.id);
  const drop = press.over && e.type === 'pointerup' && m;
  endPress(drop);
  if (drop) binDrop(m);
}
function onPressKey(e) {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  endPress();
}
function endPress(dropping) {
  window.removeEventListener('pointermove', onPressMove);
  window.removeEventListener('pointerup', onPressEnd);
  window.removeEventListener('pointercancel', onPressEnd);
  window.removeEventListener('keydown', onPressKey, true);
  if (press.ghost) press.ghost.remove();
  if (press.ghost && !dropping) binDragEnd();
  press = null;
}

function openItem(id) {
  if (id === SEQ) run('window.timeline');
  else if (mediaById(id)) A.openInSource(id);
}
function removeSelected() {
  const m = mediaById(state.binSel);
  if (m) A.removeMediaItem(m);
}

// ---------- keyboard ----------
let typed = '', typedAt = 0;

function step(delta) {
  if (!visible.length) return;
  const at = visible.indexOf(selId());
  const to = at < 0 ? (delta > 0 ? 0 : visible.length - 1) : Math.max(0, Math.min(visible.length - 1, at + delta));
  select(visible[to]);
}
// How many items one Up/Down, or one Page Up/Down, moves by in the active view.
const columns = () => (prefs.view === 'icon' ? getComputedStyle(ui.icons).gridTemplateColumns.split(' ').length : 1);
const pageSize = () => Math.max(1, Math.floor(scroller().clientHeight / ((selEl && selEl.offsetHeight) || ROW_H)) - 1) * columns();
// Typing jumps to the next name that starts with the letters; the same letter again steps on.
function typeAhead(ch) {
  const now = performance.now();
  typed = now - typedAt < 800 ? typed + ch : ch;
  typedAt = now;
  const same = [...typed].every((c) => c === typed[0]);
  const prefix = same ? typed[0] : typed;
  const at = visible.indexOf(selId());
  const from = same ? at + 1 : Math.max(at, 0);
  for (let i = 0; i < visible.length; i++) {
    const id = visible[(from + i) % visible.length];
    if (recs.get(id).d.name.toLowerCase().startsWith(prefix)) { select(id); return; }
  }
}

function onKey(e) {
  if (e.target.closest('[data-act]') && e.key === 'Enter') return;   // Enter on Locate presses Locate
  if (e.ctrlKey || e.metaKey || e.altKey) {
    if (e.altKey || e.key.toLowerCase() !== 'f') return;
    ui.search.focus(); ui.search.select();
  } else if (e.key === 'ArrowDown') step(columns());
  else if (e.key === 'ArrowUp') step(-columns());
  else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    // In the list these scroll the columns sideways, which the browser does itself.
    if (prefs.view === 'list') { e.stopPropagation(); return; }
    step(e.key === 'ArrowRight' ? 1 : -1);
  } else if (e.key === 'Home' || e.key === 'End') {
    if (visible.length) select(visible[e.key === 'Home' ? 0 : visible.length - 1]);
  } else if (e.key === 'PageDown') step(pageSize());
  else if (e.key === 'PageUp') step(-pageSize());
  else if (e.key === 'Enter') openItem(selId());
  else if (e.key === 'Delete' || e.key === 'Backspace') removeSelected();
  else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) menuForSelection();
  else if (/^[\p{L}\p{N}]$/u.test(e.key)) typeAhead(e.key.toLowerCase());
  else return;
  e.preventDefault();
  e.stopPropagation();
}

// ---------- menus ----------
// Menus hand the keyboard back to `back` (the list, or the button that opened them) when they close.
function openMenu(x, y, items, back = scroller()) {
  back.focus({ preventScroll: true });
  showMenu(x, y, items);
}

function onContextMenu(e) {
  e.preventDefault();
  const el = itemAt(e);
  if (el) { setSel(el.dataset.id); itemMenu(el.dataset.id, e.clientX, e.clientY); }
  else panelMenu(e.clientX, e.clientY);
}
// The Menu key (or Shift+F10): the menu opens at the selected item, or for the panel when there is none.
function menuForSelection() {
  const box = scroller().getBoundingClientRect();
  if (!selEl || selEl.hidden) { panelMenu(box.left + 40, box.top + 40); return; }
  reveal(selEl);
  const r = selEl.getBoundingClientRect();
  itemMenu(selId(), Math.max(box.left, r.left) + 40, r.bottom - 4);
}

function panelMenu(x, y) {
  openMenu(x, y, [
    { label: 'Import…', kbd: keyText('file.import'), action: () => run('file.import') },
    { label: 'New text layer', kbd: keyText('text.new'), action: () => run('text.new') },
  ]);
}

function itemMenu(id, x, y) {
  if (id === SEQ) { openMenu(x, y, [{ label: 'Open in timeline', kbd: keyText('window.timeline'), action: () => run('window.timeline') }]); return; }
  const d = recs.get(id) && recs.get(id).d;
  if (!d || !mediaById(id)) return;
  const ready = d.status === 'online' || d.status === 'proxy';
  // The media object can be replaced by an undo while the menu is open, so each action looks it up again.
  const withMedia = (fn) => () => { const m = mediaById(id); if (m) fn(m); };
  const place = (cmd) => withMedia((m) => { A.openInSource(m.id); run(cmd); });
  openMenu(x, y, [
    { label: 'Open in Source monitor', action: withMedia((m) => A.openInSource(m.id)) },
    { label: 'Insert at playhead', kbd: keyText('source.insert'), disabled: !ready, action: place('source.insert') },
    { label: 'Overwrite at playhead', kbd: keyText('source.overwrite'), disabled: !ready, action: place('source.overwrite') },
    'sep',
    { label: 'Replace selected clips with this', disabled: !state.sel.size, action: withMedia((m) => { setSel(m.id); run('clip.replace'); }) },
    { label: 'Select its clips in the timeline', disabled: !d.used, action: withMedia((m) => setSelection(clipsUsing(m.id))) },
    'sep',
    { label: 'Locate file…', action: () => locate(id) },
    d.status === 'proxy' ? { label: 'Attach original…', action: () => attachOriginal(id) } : null,
    { label: 'Save a copy…', disabled: !ready, action: withMedia((m) => A.saveMediaCopy(m)) },
    'sep',
    { label: 'Label ▸', action: () => labelMenu(id, x, y) },
    'sep',
    { label: 'Remove from project', action: withMedia((m) => A.removeMediaItem(m)) },
  ].filter(Boolean));
}

// Clips of a file that can be selected: those on unlocked tracks, as everywhere else in the timeline.
const clipsUsing = (mediaId) => state.project.clips.filter((c) => c.mediaId === mediaId && !trackById(c.trackId).locked).map((c) => c.id);

function labelMenu(id, x, y) {
  const m = mediaById(id);
  if (!m) return;
  const set = (color) => () => {
    const cur = mediaById(id);
    if (!cur) return;
    if (color) cur.label = color; else delete cur.label;
    commit();
  };
  openMenu(x, y, [
    ...LABELS.map(([name, color]) => ({ label: (m.label === color ? '✓ ' : '') + name, swatch: color, action: set(color) })),
    'sep',
    { label: 'No label', disabled: !m.label, action: set(null) },
  ]);
}

// ---------- files for one item ----------
function pickFile(accept, onFile) {
  ui.file.accept = accept;
  ui.file.onchange = () => {
    const file = ui.file.files[0];
    ui.file.value = '';
    if (file) onFile(file);
  };
  ui.file.click();
}
const acceptFor = (m) => (m.kind === 'audio' ? 'audio/*' : 'video/*,image/*');

function locate(id) {
  const m = mediaById(id);
  if (m) pickFile(acceptFor(m), (file) => { const cur = mediaById(id); if (cur) A.locateMedia(cur, file); });
}
// Import pairs an original with its preview copy by file name, so the chosen file is handed over under
// the item's own name: that attaches it to this item whatever it is called on disk.
function attachOriginal(id) {
  const m = mediaById(id);
  if (!m) return;
  pickFile(acceptFor(m), (file) => {
    const cur = mediaById(id);
    if (cur) A.importMedia([new File([file], cur.name, { type: file.type, lastModified: file.lastModified })]);
  });
}

// ---------- frame rates ----------
// The project file does not record frame rates, so they are read from the files that are here, one at a
// time, and remembered for as long as the item keeps the same file.
const rates = new Map();   // media id -> { blob, value, text }
let readingRates = false;

async function readRates() {
  if (readingRates) return;
  readingRates = true;
  try {
    const MB = await loadMB();
    const pending = () => state.project.media.find((m) => m.kind !== 'image' && rt.get(m.id)?.status === 'ready' && exportBlob(m.id) && rates.get(m.id)?.blob !== exportBlob(m.id));
    for (let m = MB && pending(); m; m = pending()) {
      const blob = exportBlob(m.id);
      const found = { blob, value: 0, text: NIL };
      rates.set(m.id, found);
      try {
        const input = new MB.Input({ source: new MB.BlobSource(blob), formats: MB.ALL_FORMATS });
        if (m.kind === 'audio') {
          const track = await input.getPrimaryAudioTrack();
          if (track) { found.value = track.sampleRate; found.text = `${track.sampleRate} Hz`; }
        } else {
          const track = await input.getPrimaryVideoTrack();
          const stats = track && await track.computePacketStats(60);
          if (stats && stats.averagePacketRate > 0) { found.value = stats.averagePacketRate; found.text = stats.averagePacketRate.toFixed(2) + ' fps'; }
        }
        input.dispose();
      } catch { /* unreadable here: the column keeps its dash */ }
      scheduleSync();
    }
  } finally { readingRates = false; }
}
