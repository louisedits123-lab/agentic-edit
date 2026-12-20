// The keyboard shortcuts sheet: every command that has a key, in groups, with a search box.

import { IS_MAC, allCommands, keyText } from './commands.js';
import { openModal, h } from './ui.js';

const GROUPS = ['Playback', 'Marking', 'Editing', 'Tools', 'Timeline view', 'Clip', 'File', 'Panels'];
const TIMELINE_VIEW = ['seq.zoomIn', 'seq.zoomOut', 'seq.zoomFit', 'seq.snap', 'seq.linked'];
const LISTED_LAST = ['seq.prevEdit', 'seq.nextEdit', 'edit.shortcuts', 'help.shortcuts'];   // guests in their group: after its own commands

// Commands are grouped by what they are for. Anything new lands in Editing until it is given a home here.
function groupOf(id) {
  const area = id.split('.')[0];
  if (area === 'play' || id === 'seq.prevEdit' || id === 'seq.nextEdit') return 'Playback';
  if (area === 'mark' || area === 'marker') return 'Marking';
  if (area === 'tool') return 'Tools';
  if (area === 'view' || TIMELINE_VIEW.includes(id)) return 'Timeline view';
  if (area === 'clip') return 'Clip';
  if (area === 'file') return 'File';
  if (area === 'window' || area === 'help' || id === 'edit.shortcuts') return 'Panels';
  return 'Editing';
}

// keyText() writes a command's first shortcut; its other shortcuts are written the same way here.
const KEY_NAMES = { Left: '←', Right: '→', Up: '↑', Down: '↓', Delete: 'Del', Backspace: '⌫' };
const MAC_NAMES = { Mod: '⌘', Shift: '⇧', Alt: '⌥' };
function comboText(combo) {
  const parts = combo.split('+');
  if (IS_MAC) return parts.map((p) => MAC_NAMES[p] || KEY_NAMES[p] || p).join('');
  return parts.map((p) => (p === 'Mod' ? 'Ctrl' : KEY_NAMES[p] || p)).join('+');
}

// What the mouse does with a key held down. These are not commands, so they are listed by hand.
function mouseRows() {
  const mod = IS_MAC ? '⌘' : 'Ctrl', alt = IS_MAC ? '⌥' : 'Alt', shift = IS_MAC ? '⇧' : 'Shift';
  const and = IS_MAC ? ' ' : '+';
  return [
    ['Select only the picture or the sound of a linked clip', [alt + and + 'click']],
    ['Add to the selection', [shift + and + 'click']],
    ['Ripple trim', [mod + ' while trimming']],
    ['Insert instead of overwrite', [mod + ' while dropping']],
    ['Duplicate a clip', [alt + and + 'drag']],
    ['Zoom the timeline', [alt + and + 'wheel', mod + and + 'wheel']],
    ['Open a clip in the Source monitor', ['Double-click']],
  ];
}

// [[group name, [[label, [key texts]]]]], in sheet order. Commands that share a label ("Keyboard shortcuts") share a row.
function shortcutGroups() {
  const groups = new Map(GROUPS.map((name) => [name, new Map()]));
  const late = (cmd) => LISTED_LAST.includes(cmd.id);
  const commands = allCommands().filter((cmd) => cmd.keys.length);
  for (const c of commands.filter((cmd) => !late(cmd)).concat(commands.filter(late))) {
    const rows = groups.get(groupOf(c.id));
    const label = c.label.replace(/…$/, '');
    const keys = [keyText(c.id), ...c.keys.slice(1).map(comboText)];
    rows.set(label, (rows.get(label) || []).concat(keys));
  }
  return [...groups].map(([name, rows]) => [name, [...rows]]).filter(([, rows]) => rows.length).concat([['Mouse', mouseRows()]]);
}

// Keeps Tab inside a dialog while it is the top one. Returns a function that lets go again.
export function trapFocus(box) {
  box.tabIndex = -1;   // so a click on the dialog's own background keeps focus inside it
  const onKey = (e) => {
    if (e.key !== 'Tab' || box.parentElement.nextElementSibling) return;
    const stops = [...box.querySelectorAll('button, input, select, textarea, video, [tabindex]')]
      .filter((el) => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
    const here = document.activeElement;
    const edge = e.shiftKey ? stops[0] : stops[stops.length - 1];
    if (stops.length && here !== edge && box.contains(here) && here !== box) return;
    e.preventDefault();
    const to = e.shiftKey ? stops[stops.length - 1] : stops[0];
    if (to) to.focus();
  };
  document.addEventListener('keydown', onKey, true);
  return () => document.removeEventListener('keydown', onKey, true);
}

let sheetOpen = false;

export function showShortcuts() {
  if (sheetOpen) return;
  const groups = shortcutGroups();
  const total = groups.reduce((n, [, rows]) => n + rows.length, 0);
  const search = h('input', {
    type: 'search', id: 'keys-search', class: 'keys-search', placeholder: 'Search shortcuts', autocomplete: 'off',
    title: 'Type part of a name or a key', 'aria-label': 'Search shortcuts',
  });
  search.spellcheck = false;
  const count = h('output', { id: 'keys-count', class: 'keys-count', 'aria-live': 'polite' });
  const empty = h('p', { class: 'keys-empty', id: 'keys-empty', hidden: true });
  const sections = groups.map(([name, rows]) => h('section', { class: 'keys-group', 'data-group': name },
    h('h4', { class: 'keys-head', text: name }),
    rows.map(([label, keys]) => h('div', { class: 'keys-row', 'data-find': `${label} ${keys.join(' ')} ${name}`.toLowerCase() },
      h('span', { class: 'keys-label', text: label }),
      h('span', { class: 'keys-keys' }, keys.map((k) => h('kbd', { class: 'keys-key', text: k })))))));
  // The columns sit inside the scrolling box: columns of a fixed height would run off sideways instead.
  const list = h('div', { class: 'keys-list', id: 'keys-list' }, h('div', { class: 'keys-cols' }, sections), empty);

  const filter = () => {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const section of sections) {
      let any = false;
      for (const row of section.querySelectorAll('.keys-row')) {
        const hit = words.every((w) => row.dataset.find.includes(w));
        row.hidden = !hit;
        any = any || hit;
        shown += hit ? 1 : 0;
      }
      section.hidden = !any;
    }
    empty.hidden = shown > 0;
    empty.textContent = shown ? '' : `No shortcut matches “${search.value.trim()}”.`;
    count.textContent = words.length ? `${shown} of ${total}` : `${total} shortcuts`;
  };
  search.addEventListener('input', filter);
  filter();

  let release = null;
  const modal = openModal({
    title: 'Keyboard shortcuts',
    body: h('div', { class: 'keys-sheet' }, h('div', { class: 'keys-bar' }, search, count), list),
    actions: [{ label: 'Close', primary: true, onClick: (m) => m.close() }],
    onClose: () => { sheetOpen = false; release(); },
  });
  sheetOpen = true;
  modal.el.classList.add('keys-dialog');
  Object.assign(modal.el.querySelector('.modal-actions button'), { id: 'keys-close', title: 'Close the shortcuts sheet (Esc)' });
  release = trapFocus(modal.el);
  search.focus();
}
