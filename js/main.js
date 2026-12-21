// Boot and the page shell: panels, splitters, tabs, file drops, banners.

import { state, on, emit, setProject, newProject, normalizeProject, loadAutosave, commit } from './store.js';
import { initTimeline, zoomHome, dropPointAt } from './timeline.js';
import { initProgram } from './program.js';
import { initSource } from './source.js';
import { initEffectControls } from './effectcontrols.js';
import { initProject } from './project.js';
import { initMenus } from './menus.js';
import { initMeters } from './meters.js';
import './text.js';
import { A } from './actions.js';
import { handleKey, provide, run, keyText, command } from './commands.js';
import { pause, seek, requestDraw } from './player.js';
import { restoreMedia, pruneCache, loadMB, kindOf } from './media.js';
import { toast, showMenu, closeMenu, warmDownloads, h } from './ui.js';
import { openExportDialog } from './exportui.js';
import { showShortcuts } from './shortcuts.js';

const $ = (s) => document.querySelector(s);
const BUNDLE_SEEN = 'cutroom.bundleSeen';

// ---------- shell ----------
function wireShell() {
  $('#btn-export').addEventListener('click', () => run('file.export'));
  $('#file-media').addEventListener('change', (e) => { A.importMedia(e.target.files); e.target.value = ''; });
  $('#file-project').addEventListener('change', (e) => { if (e.target.files[0]) A.openProjectFile(e.target.files[0]); e.target.value = ''; });
  provide('file.open', () => $('#file-project').click());
  provide('file.import', () => $('#file-media').click());
  provide('file.link', () => $('#file-media').click());
  provide('file.export', openExportDialog);
  provide('help.shortcuts', showShortcuts);

  const nameEl = $('#project-name');
  nameEl.addEventListener('change', () => {
    const v = nameEl.value.trim() || 'Untitled cut';
    nameEl.value = v;
    if (v !== state.project.name) { state.project.name = v; commit(); }
  });
  on('project', () => {
    if (document.activeElement !== nameEl) nameEl.value = state.project.name;
    $('#program-name').textContent = state.project.name;
    $('#project-title').textContent = state.project.name;
  });
  on('notice', (msg) => toast(msg, { ms: 6000 }));
  on('saved', (ok) => { $('#save-state').textContent = ok ? 'Saved in this browser' : 'Not saved: browser storage is off'; });

  // Panel focus: the panel you last clicked gets the blue outline, as a desktop editor does.
  for (const panel of document.querySelectorAll('.panel[data-panel]')) {
    panel.addEventListener('pointerdown', () => {
      const name = panel.dataset.panel === 'source' && !$('#effects-body').hidden ? 'effects' : panel.dataset.panel;
      if (state.focus !== name) { state.focus = name; emit('focus'); }
    }, true);
  }
  on('focus', paintFocus);
  paintFocus();

  // Source / Effect Controls tabs.
  for (const tab of document.querySelectorAll('#panel-source .tab')) tab.addEventListener('click', () => showTab(tab.dataset.tab));
  on('selection', () => { if (state.sel.size) showTab('effects'); });
  on('source', () => showTab('source'));

  initWorkspace();
  initSplitters();
  initFileDrop();
  window.addEventListener('keydown', handleKey);
}

function paintFocus() {
  const name = state.focus === 'effects' ? 'source' : state.focus;
  for (const panel of document.querySelectorAll('.panel[data-panel]')) panel.classList.toggle('focused', panel.dataset.panel === name);
  if (state.focus === 'effects') showTab('effects');
  if (state.focus === 'source') showTab('source');
  document.body.classList.toggle('show-project', state.focus === 'project');
  document.body.classList.toggle('show-source', state.focus === 'source' || state.focus === 'effects');
}
function showTab(name) {
  for (const tab of document.querySelectorAll('#panel-source .tab')) {
    const on = tab.dataset.tab === name;
    tab.classList.toggle('on', on);
    tab.setAttribute('aria-selected', String(on));
  }
  $('#source-body').hidden = name !== 'source';
  $('#effects-body').hidden = name !== 'effects';
}

// ---------- workspaces ----------
// The same panels in two arrangements. The vertical one is a grid on #workspace; the rows that group the
// panels in the editing workspace step aside (display: contents), so nothing moves in the page.
function initWorkspace() {
  let saved = null;
  try { saved = localStorage.getItem('cutroom.workspace'); } catch { /* storage off */ }
  if (saved === 'vertical') state.workspace = 'vertical';
  for (const btn of document.querySelectorAll('#ws-switch .ws-btn')) {
    btn.title += ` (${keyText('window.ws.' + btn.dataset.ws)})`;
    btn.addEventListener('click', () => A.setWorkspace(btn.dataset.ws));
  }
  on('workspace', paintWorkspace);
  paintWorkspace();
}
function paintWorkspace() {
  const vertical = state.workspace === 'vertical';
  $('#workspace').classList.toggle('ws-vertical', vertical);
  for (const btn of document.querySelectorAll('#ws-switch .ws-btn')) btn.setAttribute('aria-checked', String(btn.dataset.ws === state.workspace));
  // Panels measure themselves on a resize; tell them the room changed, now and once the layout has settled.
  window.dispatchEvent(new Event('resize'));
  requestAnimationFrame(() => { window.dispatchEvent(new Event('resize')); requestDraw(); });
}

// Draggable dividers between panels. Sizes are kept as CSS variables on the root, one set per workspace.
function initSplitters() {
  const root = document.documentElement;
  const ws = $('#workspace');
  const rect = (el) => el.getBoundingClientRect();
  // prop: the variable the divider sets. box: the area it moves within. size: the panel's size now.
  // min: the least the panel may be; keep: what must stay for the panels on the other side.
  // fromEnd: the panel is on the far side of the divider (its size counts from the right edge).
  const layouts = {
    editing: {
      'split-main': { prop: '--top-h', axis: 'y', min: 150, keep: 140, box: () => rect(ws), size: () => $('#panel-source').offsetHeight },
      'split-top': { prop: '--source-w', axis: 'x', min: 220, keep: 260, box: () => rect($('#ws-top')), size: () => $('#panel-source').offsetWidth },
      'split-bottom': { prop: '--project-w', axis: 'x', min: 170, keep: 300, box: () => rect($('#ws-bottom')), size: () => $('#panel-project').offsetWidth },
    },
    vertical: {
      'split-main': { prop: '--v-top-h', axis: 'y', min: 150, keep: 140, box: () => rect(ws), size: () => $('#panel-source').offsetHeight },
      // Source | Project share the width left of the Program monitor.
      'split-top': { prop: '--v-source-w', axis: 'x', min: 220, keep: 180, box: () => { const a = rect(ws), b = rect($('#panel-project')); return { left: a.left, top: a.top, width: b.right - a.left, height: a.height }; }, size: () => $('#panel-source').offsetWidth },
      // The divider beside the Program monitor sets the monitor's width.
      'split-bottom': { prop: '--v-program-w', axis: 'x', min: 240, keep: 420, fromEnd: true, box: () => rect(ws), size: () => $('#panel-program').offsetWidth },
    },
  };
  for (const el of [$('#split-main'), $('#split-top'), $('#split-bottom')]) {
    const def = () => layouts[state.workspace][el.id];
    const set = (px) => {
      const d = def(), b = d.box();
      const room = d.axis === 'y' ? b.height : b.width;
      root.style.setProperty(d.prop, Math.round(Math.max(d.min, Math.min(room - d.keep, px))) + 'px');
      window.dispatchEvent(new Event('resize'));
    };
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      el.classList.add('dragging');
      // Sizes follow the pointer from where the divider was grabbed, so nothing jumps on the first move.
      const d = def(), size0 = d.size(), at0 = d.axis === 'y' ? e.clientY : e.clientX;
      const move = (ev) => set(size0 + ((d.axis === 'y' ? ev.clientY : ev.clientX) - at0) * (d.fromEnd ? -1 : 1));
      const up = () => { el.classList.remove('dragging'); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
      el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    });
    el.addEventListener('keydown', (e) => {
      const step = { ArrowUp: -24, ArrowLeft: -24, ArrowDown: 24, ArrowRight: 24 }[e.key];
      if (!step) return;
      e.preventDefault(); e.stopPropagation();
      const d = def();
      set(d.size() + (d.fromEnd ? -step : step));
    });
  }
}

function initFileDrop() {
  const veil = $('#drop-veil');
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; veil.hidden = false; });
  window.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) veil.hidden = true; });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0; veil.hidden = true;
    const files = [...e.dataTransfer.files];
    const proj = files.find((f) => /\.json$/i.test(f.name));
    if (proj && !files.some((f) => kindOf(f))) { A.openProjectFile(proj); return; }
    A.importMedia(files.filter((f) => kindOf(f)), dropPointAt(e.clientX, e.clientY));
  });
}

// ---------- menus ----------
function menuItems(ids) {
  return ids.map((id) => {
    if (id === '-') return 'sep';
    const c = command(id);
    return { label: (c.checked && c.checked() ? '✓ ' : '') + c.label, kbd: keyText(id), disabled: !!(c.enabled && !c.enabled()), action: () => run(id) };
  });
}
function clipMenu(x, y) {
  showMenu(x, y, menuItems(['edit.cut', 'edit.copy', 'edit.clear', 'edit.rippleDelete', '-', 'seq.addEdit', 'clip.enable', 'clip.link', 'clip.mute', '-', 'clip.replace']));
}
function laneMenu(x, y, info) {
  showMenu(x, y, [
    { label: 'Paste here', kbd: keyText('edit.paste'), disabled: !A.canPaste(), action: () => A.paste(info.time) },
    { label: 'Ripple delete gap', kbd: keyText('edit.clear'), disabled: !info.gap, action: () => A.deleteSel(true) },
    'sep',
    { label: 'Move playhead here', action: () => { pause(); seek(info.time); } },
  ]);
}

// ---------- boot ----------
function readSeen() { try { return localStorage.getItem(BUNDLE_SEEN); } catch { return null; } }
function markSeen(tag) { try { localStorage.setItem(BUNDLE_SEEN, tag); } catch { /* storage off */ } }

async function fetchBundle() {
  if (location.protocol === 'file:') return null;   // opened straight from disk: nothing ships beside it
  try {
    const res = await fetch('project.json', { cache: 'no-store' });
    if (!res.ok) return null;
    const raw = await res.json();
    return raw && Array.isArray(raw.clips) ? raw : null;
  } catch { return null; }
}

// A newer copy of the page can carry better names for the files it ships (the b-roll images now go by
// their own file names). A project saved in this browser takes them without losing its edits, unless
// the file was renamed or relinked here.
function adoptNames(saved, bundle) {
  const fresh = new Map((bundle.media || []).filter((m) => m && m.src).map((m) => [m.src, m.name]));
  const other = new Map((bundle.media || []).filter((m) => m && Array.isArray(m.aka)).map((m) => [m.id, m.aka]));
  for (const m of saved.media || []) {
    const name = m && m.src && fresh.get(m.src);
    if (name && name !== m.name && m.name === String(m.src).split('/').pop()) m.name = name;
    if (m && !m.aka && other.has(m.id)) m.aka = other.get(m.id);   // other names a file goes by, so it links under them
  }
}

function offerBundle(bundle, tag) {
  const banner = $('#banner');
  banner.textContent = '';
  const done = () => { markSeen(tag); banner.hidden = true; };
  banner.append(
    h('span', { text: `A new cut, “${bundle.name || 'Untitled'}”, was added to this page. Loading it replaces the timeline you have open here.` }),
    h('button', { type: 'button', class: 'chip-btn', text: 'Load the new cut', onclick: () => { done(); A.loadProject(bundle); requestAnimationFrame(zoomHome); } }),
    h('button', { type: 'button', class: 'chip-btn', text: 'Keep mine', onclick: done }));
  banner.hidden = false;
}

async function start(hot) {
  initMenus($('#menus'));
  initProgram($('#program-body'));
  initSource($('#source-body'));
  initEffectControls($('#effects-body'));
  initProject($('#project-body'));
  initTimeline({
    clipMenu, laneMenu, closeMenus: closeMenu, run,
    openClip: (c) => { if (c.mediaId) A.openInSource(c.mediaId, c.in, c.in + c.dur); },
    addTracks: () => run('seq.addTracks'),
  });
  initMeters($('#meters'));
  wireShell();
  warmDownloads();
  loadMB();

  const saved = (hot && hot.project) || loadAutosave();
  const bundle = await fetchBundle();
  const tag = bundle ? `${bundle.id || 'bundle'}:${bundle.rev || 1}` : null;
  let raw = saved;
  if (bundle && !saved) { raw = bundle; markSeen(tag); }
  if (bundle && saved) adoptNames(saved, bundle);
  let project;
  try { project = raw ? normalizeProject(raw) : newProject(); } catch { project = newProject(); }
  setProject(project);
  if (bundle && saved && readSeen() !== tag) offerBundle(bundle, tag);

  requestAnimationFrame(() => requestAnimationFrame(zoomHome));
  await restoreMedia();
  pruneCache();
}

const hotApi = window.claude && window.claude.hot;
if (hotApi && hotApi.snapshot) hotApi.snapshot(() => ({ project: state.project }));
if (hotApi && hotApi.ready) hotApi.ready(start);
else start((hotApi && hotApi.data) || {});
