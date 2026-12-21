// Command registry: every menu item, button and keyboard shortcut runs a command from here.
// Default shortcuts follow the usual desktop editing layout (J K L, I O, Q W, comma and period, tool keys).

import { state } from './store.js';
import { A } from './actions.js';
import { pause, togglePlay, shuttle } from './player.js';
import { zoomBy, zoomFit, cancelDrag } from './timeline.js';
import { closeMenu, closeTopModal, modalOpen } from './ui.js';

export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || '');

const cmds = new Map();
const byKey = new Map();
const hooks = {};   // commands whose work lives in another module (export dialog, shortcuts sheet, file pickers)

// def: { label, keys?: string | string[], run, enabled?: () => boolean, checked?: () => boolean }
// Keys are written like 'Mod+Shift+K' (Mod = Ctrl, or Cmd on a Mac), 'Alt+Left', 'Space', ';'.
function register(id, def) {
  const keys = def.keys ? [].concat(def.keys) : [];
  cmds.set(id, { id, ...def, keys });
  for (const k of keys) byKey.set(k, id);
}
// Other modules supply the body of a hook command: provide('file.export', openExportDialog).
export function provide(name, fn) { hooks[name] = fn; }
// A panel can take over commands while it has focus: providePanel('source', { 'mark.in': fn, 'play.toggle': fn }).
// The Source monitor uses this so I, O, Space, J K L and the arrow keys act on it instead of the sequence.
const panelHandlers = {};
export function providePanel(panel, handlers) { panelHandlers[panel] = { ...(panelHandlers[panel] || {}), ...handlers }; }
const hook = (name) => () => { if (hooks[name]) hooks[name](); };

export const command = (id) => cmds.get(id);
export const allCommands = () => [...cmds.values()];
export function run(id) {
  const c = cmds.get(id);
  if (!c) return false;
  const own = panelHandlers[state.focus] && panelHandlers[state.focus][id];
  if (own) { own(); return true; }
  if (c.enabled && !c.enabled()) return false;
  c.run();
  return true;
}
// Shortcut as shown to the person: "Ctrl+Shift+K" or "⇧⌘K".
export function keyText(id) {
  const c = cmds.get(id);
  if (!c || !c.keys.length) return '';
  const parts = c.keys[0].split('+');
  const names = { Left: '←', Right: '→', Up: '↑', Down: '↓', Space: 'Space', Delete: 'Del', Backspace: '⌫' };
  if (IS_MAC) {
    const sym = { Mod: '⌘', Shift: '⇧', Alt: '⌥' };
    return parts.map((p) => sym[p] || names[p] || p).join('');
  }
  return parts.map((p) => (p === 'Mod' ? 'Ctrl' : names[p] || p)).join('+');
}

const hasSel = () => state.sel.size > 0;
const hasSelOrGap = () => state.sel.size > 0 || !!state.gapSel;
const tool = (name) => ({ run: () => A.setTool(name), checked: () => state.tool === name });

// ---------- File ----------
register('file.new', { label: 'New project', run: () => A.newProject() });
register('file.open', { label: 'Open project…', keys: 'Mod+O', run: hook('file.open') });
register('file.save', { label: 'Save project file', keys: 'Mod+S', run: () => A.saveProject() });
register('file.import', { label: 'Import…', keys: 'Mod+I', run: hook('file.import') });
register('file.link', { label: 'Link offline media…', run: hook('file.link') });
register('project.find', { label: 'Find in project', keys: 'Mod+F', run: hook('project.find') });
register('file.export', { label: 'Export media…', keys: ['Mod+M', 'Mod+E'], run: hook('file.export') });

// ---------- Edit ----------
register('edit.undo', { label: 'Undo', keys: 'Mod+Z', run: () => A.undo() });
register('edit.redo', { label: 'Redo', keys: ['Mod+Shift+Z', 'Mod+Y'], run: () => A.redo() });
register('edit.cut', { label: 'Cut', keys: 'Mod+X', run: () => A.cut(), enabled: hasSel });
register('edit.copy', { label: 'Copy', keys: 'Mod+C', run: () => A.copy(), enabled: hasSel });
register('edit.paste', { label: 'Paste', keys: 'Mod+V', run: () => A.paste(), enabled: () => A.canPaste() });
register('edit.clear', { label: 'Clear', keys: ['Delete', 'Backspace'], run: () => A.deleteSel(false), enabled: hasSelOrGap });
register('edit.rippleDelete', { label: 'Ripple delete', keys: ['Shift+Delete', 'Alt+Backspace', 'Shift+Backspace'], run: () => A.deleteSel(true), enabled: hasSelOrGap });
register('edit.selectAll', { label: 'Select all', keys: 'Mod+A', run: () => A.selectAll() });
register('edit.deselectAll', { label: 'Deselect all', keys: 'Mod+Shift+A', run: () => A.deselect() });
register('edit.shortcuts', { label: 'Keyboard shortcuts…', keys: 'Mod+Alt+K', run: hook('help.shortcuts') });

// ---------- Clip ----------
register('clip.enable', { label: 'Enable', keys: 'Shift+E', run: () => A.toggleEnable(), enabled: hasSel, checked: () => [...state.sel].every((id) => state.project.clips.find((c) => c.id === id)?.enabled !== false) && hasSel() });
register('clip.link', { label: 'Link / unlink', keys: 'Mod+L', run: () => A.toggleLink(), enabled: hasSel });
register('clip.mute', { label: 'Mute sound', run: () => A.toggleMuteSel(), enabled: hasSel });
register('clip.replace', { label: 'Replace with clip from Project panel', run: () => A.replaceWithBin(), enabled: () => hasSel() && !!state.binSel });
register('clip.nudgeLeft', { label: 'Nudge one frame left', keys: 'Alt+Left', run: () => A.nudge(-1), enabled: hasSel });
register('clip.nudgeRight', { label: 'Nudge one frame right', keys: 'Alt+Right', run: () => A.nudge(1), enabled: hasSel });
register('clip.nudgeLeft5', { label: 'Nudge five frames left', keys: 'Alt+Shift+Left', run: () => A.nudge(-5), enabled: hasSel });
register('clip.nudgeRight5', { label: 'Nudge five frames right', keys: 'Alt+Shift+Right', run: () => A.nudge(5), enabled: hasSel });
register('clip.trackUp', { label: 'Move to track above', keys: 'Alt+Up', run: () => A.nudgeTrack(-1), enabled: hasSel });
register('clip.trackDown', { label: 'Move to track below', keys: 'Alt+Down', run: () => A.nudgeTrack(1), enabled: hasSel });

// ---------- Sequence ----------
register('seq.addEdit', { label: 'Add edit', keys: 'Mod+K', run: () => A.splitAtPlayhead() });
register('seq.addEditAll', { label: 'Add edit to all tracks', keys: 'Mod+Shift+K', run: () => A.addEditAll() });
register('seq.rippleTrimPrev', { label: 'Ripple trim previous edit to playhead', keys: 'Q', run: () => A.rippleTrim('prev') });
register('seq.rippleTrimNext', { label: 'Ripple trim next edit to playhead', keys: 'W', run: () => A.rippleTrim('next') });
register('seq.lift', { label: 'Lift', keys: ';', run: () => A.liftOrExtract(false) });
register('seq.extract', { label: 'Extract', keys: "'", run: () => A.liftOrExtract(true) });
register('seq.selectAtPlayhead', { label: 'Select clip at playhead', keys: 'D', run: () => A.selectAtPlayhead() });
register('seq.prevEdit', { label: 'Go to previous edit point', keys: 'Up', run: () => A.gotoEdit(-1) });
register('seq.nextEdit', { label: 'Go to next edit point', keys: 'Down', run: () => A.gotoEdit(1) });
register('seq.snap', { label: 'Snap in timeline', keys: 'S', run: () => A.toggleSnap(), checked: () => state.snap });
register('seq.linked', { label: 'Linked selection', run: () => A.toggleLinked(), checked: () => state.linked });
register('seq.zoomIn', { label: 'Zoom in', keys: ['=', 'Shift+='], run: () => zoomBy(1.4) });
register('seq.zoomOut', { label: 'Zoom out', keys: '-', run: () => zoomBy(1 / 1.4) });
register('seq.zoomFit', { label: 'Zoom to sequence', keys: '\\', run: () => zoomFit() });
register('seq.addTracks', { label: 'Add tracks', run: () => A.addTrackPair() });

// ---------- Markers ----------
register('mark.in', { label: 'Mark in', keys: 'I', run: () => A.mark('in') });
register('mark.out', { label: 'Mark out', keys: 'O', run: () => A.mark('out') });
register('mark.clip', { label: 'Mark clip', keys: 'X', run: () => A.markClip() });
register('mark.gotoIn', { label: 'Go to in', keys: 'Shift+I', run: () => A.gotoMark('in') });
register('mark.gotoOut', { label: 'Go to out', keys: 'Shift+O', run: () => A.gotoMark('out') });
register('mark.clearIn', { label: 'Clear in', keys: 'Mod+Shift+I', run: () => A.clearMark('in') });
register('mark.clearOut', { label: 'Clear out', keys: 'Mod+Shift+O', run: () => A.clearMark('out') });
register('mark.clearInOut', { label: 'Clear in and out', keys: 'Mod+Shift+X', run: () => A.clearMark() });
register('marker.add', { label: 'Add marker', keys: 'M', run: () => A.addMarker() });
register('marker.next', { label: 'Go to next marker', keys: 'Shift+M', run: () => A.gotoMarker(1) });
register('marker.prev', { label: 'Go to previous marker', keys: 'Mod+Shift+M', run: () => A.gotoMarker(-1) });
register('marker.clear', { label: 'Clear selected marker', keys: 'Mod+Alt+M', run: () => A.clearMarker(false) });
register('marker.clearAll', { label: 'Clear all markers', keys: 'Mod+Alt+Shift+M', run: () => A.clearMarker(true) });

// ---------- Graphics ----------
register('text.new', { label: 'New text layer', keys: 'Mod+T', run: () => A.newText() });

// ---------- Playback ----------
register('play.toggle', { label: 'Play / stop', keys: 'Space', run: () => togglePlay() });
register('play.back', { label: 'Shuttle left', keys: 'J', run: () => shuttle(-1) });
register('play.stop', { label: 'Shuttle stop', keys: 'K', run: () => pause() });
register('play.forward', { label: 'Shuttle right', keys: 'L', run: () => shuttle(1) });
register('play.inToOut', { label: 'Play in to out', keys: 'Mod+Shift+Space', run: () => A.playInToOut() });
register('play.stepBack', { label: 'Step back one frame', keys: 'Left', run: () => A.step(-1) });
register('play.stepForward', { label: 'Step forward one frame', keys: 'Right', run: () => A.step(1) });
register('play.stepBack5', { label: 'Step back five frames', keys: 'Shift+Left', run: () => A.step(-5) });
register('play.stepForward5', { label: 'Step forward five frames', keys: 'Shift+Right', run: () => A.step(5) });
register('play.start', { label: 'Go to sequence start', keys: 'Home', run: () => A.gotoStart() });
register('play.end', { label: 'Go to sequence end', keys: 'End', run: () => A.gotoEnd() });

// ---------- Tools ----------
register('tool.select', { label: 'Selection tool', keys: 'V', ...tool('select') });
register('tool.trackfwd', { label: 'Track select forward tool', keys: 'A', ...tool('trackfwd') });
register('tool.ripple', { label: 'Ripple edit tool', keys: 'B', ...tool('ripple') });
register('tool.roll', { label: 'Rolling edit tool', keys: 'N', ...tool('roll') });
register('tool.razor', { label: 'Razor tool', keys: 'C', ...tool('razor') });
register('tool.slip', { label: 'Slip tool', keys: 'Y', ...tool('slip') });
register('tool.slide', { label: 'Slide tool', keys: 'U', ...tool('slide') });
register('tool.hand', { label: 'Hand tool', keys: 'H', ...tool('hand') });
register('tool.zoom', { label: 'Zoom tool', keys: 'Z', ...tool('zoom') });
register('tool.type', { label: 'Type tool', keys: 'T', ...tool('type') });

// ---------- Source monitor ----------
register('source.insert', { label: 'Insert', keys: ',', run: () => A.sourceEdit(true) });
register('source.overwrite', { label: 'Overwrite', keys: '.', run: () => A.sourceEdit(false) });

// ---------- View / Window ----------
register('view.proxies', { label: 'Play preview copies (smoother)', run: () => A.setProxies(!state.proxies), checked: () => state.proxies });
register('window.ws.editing', { label: 'Workspace: Editing', keys: 'Alt+Shift+1', run: () => A.setWorkspace('editing'), checked: () => state.workspace === 'editing' });
register('window.ws.vertical', { label: 'Workspace: Vertical', keys: 'Alt+Shift+2', run: () => A.setWorkspace('vertical'), checked: () => state.workspace === 'vertical' });
register('window.project', { label: 'Project', keys: 'Shift+1', run: () => A.focusPanel('project') });
register('window.source', { label: 'Source monitor', keys: 'Shift+2', run: () => A.focusPanel('source') });
register('window.timeline', { label: 'Timeline', keys: 'Shift+3', run: () => A.focusPanel('timeline') });
register('window.program', { label: 'Program monitor', keys: 'Shift+4', run: () => A.focusPanel('program') });
register('window.effects', { label: 'Effect Controls', keys: 'Shift+5', run: () => A.focusPanel('effects') });
register('help.shortcuts', { label: 'Keyboard shortcuts', keys: 'Shift+/', run: hook('help.shortcuts') });

// The menu bar, top to bottom. '-' is a separator.
export const MENUS = [
  { label: 'File', items: ['file.new', 'file.open', 'file.save', '-', 'file.import', 'file.link', '-', 'file.export'] },
  { label: 'Edit', items: ['edit.undo', 'edit.redo', '-', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.clear', 'edit.rippleDelete', '-', 'edit.selectAll', 'edit.deselectAll', '-', 'project.find', '-', 'edit.shortcuts'] },
  { label: 'Clip', items: ['clip.enable', 'clip.link', 'clip.mute', '-', 'clip.replace', '-', 'clip.nudgeLeft', 'clip.nudgeRight', 'clip.trackUp', 'clip.trackDown'] },
  { label: 'Sequence', items: ['seq.addEdit', 'seq.addEditAll', 'seq.rippleTrimPrev', 'seq.rippleTrimNext', '-', 'seq.lift', 'seq.extract', '-', 'seq.zoomIn', 'seq.zoomOut', 'seq.zoomFit', '-', 'seq.snap', 'seq.linked', 'seq.selectAtPlayhead', '-', 'seq.prevEdit', 'seq.nextEdit', '-', 'seq.addTracks'] },
  { label: 'Markers', items: ['mark.in', 'mark.out', 'mark.clip', '-', 'mark.gotoIn', 'mark.gotoOut', '-', 'mark.clearIn', 'mark.clearOut', 'mark.clearInOut', '-', 'marker.add', 'marker.next', 'marker.prev', 'marker.clear', 'marker.clearAll'] },
  { label: 'Graphics', items: ['text.new', 'tool.type'] },
  { label: 'View', items: ['view.proxies', '-', 'play.toggle', 'play.inToOut', 'play.back', 'play.stop', 'play.forward', '-', 'play.start', 'play.end'] },
  { label: 'Window', items: ['window.ws.editing', 'window.ws.vertical', '-', 'window.project', 'window.source', 'window.timeline', 'window.program', 'window.effects'] },
  { label: 'Help', items: ['help.shortcuts'] },
];

// ---------- keyboard ----------
const CODE_KEYS = {
  Space: 'Space', Delete: 'Delete', Backspace: 'Backspace', ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
  Home: 'Home', End: 'End', Enter: 'Enter', Equal: '=', Minus: '-', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.',
  Slash: '/', Backquote: '`', BracketLeft: '[', BracketRight: ']', NumpadAdd: '=', NumpadSubtract: '-',
};
function keyOf(e) {
  let k = CODE_KEYS[e.code];
  if (!k && /^[a-z]$/i.test(e.key)) k = e.key.toUpperCase();
  if (!k && /^Digit\d$/.test(e.code)) k = e.code.slice(5);
  if (!k) return null;
  return (e.metaKey || e.ctrlKey ? 'Mod+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '') + k;
}
const typingIn = (t) => t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT'
  || (t.tagName === 'INPUT' && !['range', 'checkbox', 'button', 'color'].includes(t.type));

export function handleKey(e) {
  const t = e.target instanceof HTMLElement ? e.target : document.body;
  const typing = typingIn(t);
  if (e.key === 'Escape') {
    if (closeMenu() || closeTopModal() || cancelDrag()) return;
    if (typing) { t.blur(); return; }
    if (state.tool !== 'select') A.setTool('select'); else A.deselect();
    return;
  }
  if (modalOpen()) return;
  if (typing) { if (e.key === 'Enter' && t.tagName === 'INPUT') t.blur(); return; }
  // A focused slider or checkbox keeps the keys that work it.
  if (t.tagName === 'INPUT' && (t.type === 'range' ? /^(Arrow|Home|End|Page)/.test(e.key) : t.type === 'checkbox' && e.key === ' ')) return;
  const key = keyOf(e);
  const id = key && byKey.get(key);
  if (!id) return;
  e.preventDefault();
  // A held key repeats only where that helps: stepping, nudging, zooming, undo and redo.
  if (e.repeat && !/^(play\.step|clip\.nudge|seq\.zoom|edit\.undo|edit\.redo)/.test(id)) return;
  if (key === 'Space' && t.tagName === 'BUTTON') t.blur();
  run(id);
}
