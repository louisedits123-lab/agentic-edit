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
import { pause, seek } from './player.js';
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

// Draggable dividers between panels. Sizes are kept as CSS variables on the root.
function initSplitters() {
  const root = document.documentElement;
  const ws = $('#workspace');
  const defs = [
    { el: $('#split-main'), prop: '--top-h', axis: 'y', min: 150, keep: 140, box: () => ws.getBoundingClientRect() },
    { el: $('#split-top'), prop: '--source-w', axis: 'x', min: 220, keep: 260, box: () => $('#ws-top').getBoundingClientRect() },
    { el: $('#split-bottom'), prop: '--project-w', axis: 'x', min: 170, keep: 300, box: () => $('#ws-bottom').getBoundingClientRect() },
  ];
  for (const d of defs) {
    const set = (px) => {
      const b = d.box();
      const size = d.axis === 'y' ? b.height : b.width;
      root.style.setProperty(d.prop, Math.round(Math.max(d.min, Math.min(size - d.keep, px))) + 'px');
    };
    const current = () => (d.axis === 'y' ? $('#ws-top').offsetHeight : d.el.previousElementSibling.offsetWidth);
    d.el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      d.el.setPointerCapture(e.pointerId);
      d.el.classList.add('dragging');
      const b = d.box();
      const move = (ev) => set(d.axis === 'y' ? ev.clientY - b.top : ev.clientX - b.left);
      const up = () => { d.el.classList.remove('dragging'); d.el.removeEventListener('pointermove', move); d.el.removeEventListener('pointerup', up); d.el.removeEventListener('pointercancel', up); };
      d.el.addEventListener('pointermove', move); d.el.addEventListener('pointerup', up); d.el.addEventListener('pointercancel', up);
    });
    d.el.addEventListener('keydown', (e) => {
      const step = { ArrowUp: -24, ArrowLeft: -24, ArrowDown: 24, ArrowRight: 24 }[e.key];
      if (!step) return;
      e.preventDefault(); e.stopPropagation();
      set(current() + step);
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
