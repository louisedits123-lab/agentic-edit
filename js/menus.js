// The menu bar. It works like a desktop one: click a title or arrow through it, hover to switch menus,
// type a letter to jump. Every item runs a command from commands.js and shows that command's shortcut,
// tick and enabled state as they are at the moment the menu opens.

import { MENUS, command, run, keyText } from './commands.js';
import { closeMenu as closeContextMenu, h } from './ui.js';

const EDGE = 4;   // drop-downs keep this far inside the window
const TICK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

let bar = null;           // the element that holds the titles
let titles = [];          // [{ el, menu }], in MENUS order
let open = null;          // { index, drop } while a menu is showing
let returnFocus = null;   // what had the keyboard before the menu bar took it
let pressed = false;      // the mouse went down on a title: letting go over an item picks it
let lastMove = '';        // last pointer position seen over a menu, to tell real movement from a menu appearing under a still pointer

const inMenus = (el) => el instanceof Element && (bar.contains(el) || !!el.closest('.menu-drop'));
const titleIndex = (el) => titles.findIndex((t) => t.el === el);
const enabledItems = (drop) => [...drop.querySelectorAll('.menu-item:not(:disabled)')];
// Moves the highlight; an item scrolled out of a tall menu (or a title out of a narrow bar) comes into view.
function focus(el) {
  if (!el) return;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

export function initMenus(root) {
  bar = root;
  root.classList.add('menu-bar');
  root.setAttribute('role', 'menubar');
  titles = MENUS.map((menu, i) => {
    const el = h('button', {
      type: 'button', class: 'menu-title', id: 'menu-' + menu.label.toLowerCase(), role: 'menuitem', text: menu.label,
      tabIndex: i ? -1 : 0, 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    });
    root.append(el);
    return { el, menu };
  });

  root.addEventListener('pointerdown', (e) => {
    const i = titleIndex(e.target);
    if (i < 0 || e.button !== 0) return;
    if (open && open.index === i) { hide(); release(); return; }
    pressed = true;
    show(i);
  });
  // The titles take the keyboard only when show() gives it to them, never as a side effect of the press:
  // otherwise closing a menu with a second click would leave its title focused.
  root.addEventListener('mousedown', (e) => { if (titleIndex(e.target) >= 0) e.preventDefault(); });
  // A click with no pointer behind it comes from a script or an assistive tool; real clicks were handled on the way down.
  root.addEventListener('click', (e) => {
    const i = titleIndex(e.target);
    if (i < 0 || e.detail !== 0) return;
    if (open && open.index === i) { hide(); release(); } else show(i, 'first');
  });
  root.addEventListener('pointermove', (e) => {
    const i = titleIndex(e.target);
    if (open && i >= 0 && i !== open.index && e.pointerType === 'mouse') show(i);
  });
  root.addEventListener('focusin', (e) => { if (!inMenus(e.relatedTarget)) returnFocus = e.relatedTarget; });

  window.addEventListener('pointerdown', (e) => {
    pressed = false;   // a press that ended outside the window never told us
    if (inMenus(e.target)) return;
    hide();
    returnFocus = null;
    // The click may land on something that keeps focus where it is (the timeline does), so let go here.
    if (bar.contains(document.activeElement)) document.activeElement.blur();
  }, true);
  window.addEventListener('pointerup', (e) => {
    if (!pressed) return;
    pressed = false;
    const item = open && e.target instanceof Element ? e.target.closest('.menu-item') : null;
    if (item && open.drop.contains(item)) choose(item);
  }, true);
  window.addEventListener('keydown', onKey, true);
  // A button would click itself when Space comes back up; the key was already handled on the way down.
  window.addEventListener('keyup', (e) => { if (e.key === ' ' && inMenus(e.target)) e.preventDefault(); }, true);
  window.addEventListener('blur', () => { if (open) { hide(); release(); } });
  window.addEventListener('resize', () => { if (open) place(); });
}

// Builds the drop-down for one menu. Ticks and greyed items are worked out now, as the menu opens.
function build(menu) {
  const drop = h('div', { class: 'menu-drop', role: 'menu', 'aria-label': menu.label, tabIndex: -1 });
  for (const id of menu.items) {
    if (id === '-') { drop.append(h('div', { class: 'menu-sep', role: 'separator' })); continue; }
    const c = command(id);
    if (!c) continue;
    const ticked = c.checked ? !!c.checked() : null;
    const off = !!(c.enabled && !c.enabled());
    drop.append(h('button', {
      type: 'button', class: 'menu-item', 'data-cmd': id, tabIndex: -1, disabled: off, 'aria-disabled': off ? 'true' : null,
      role: ticked === null ? 'menuitem' : 'menuitemcheckbox', 'aria-checked': ticked === null ? null : String(ticked),
    },
    h('span', { class: 'menu-check', html: ticked ? TICK : '' }),
    h('span', { class: 'menu-label', text: c.label }),
    h('kbd', { class: 'menu-key', text: keyText(id) })));
  }
  drop.addEventListener('click', (e) => {
    const item = e.target.closest('.menu-item');
    if (item) choose(item);
  });
  // The highlight follows the mouse, and is the same highlight the arrow keys move.
  drop.addEventListener('pointermove', (e) => {
    const at = e.clientX + ',' + e.clientY;
    if (at === lastMove) return;
    lastMove = at;
    const item = e.target.closest('.menu-item');
    if (item) focus(item.disabled ? drop : item);
  });
  return drop;
}

// Opens menu i. `to` says where the keyboard goes: 'first' or 'last' item, or the title when left out.
function show(i, to) {
  const before = open;
  const { el, menu } = titles[i];
  const drop = build(menu);
  document.body.append(drop);
  open = { index: i, drop };
  place();
  titles.forEach((t, k) => {
    t.el.tabIndex = k === i ? 0 : -1;
    t.el.setAttribute('aria-expanded', String(k === i));
  });
  const items = enabledItems(drop);
  focus((to === 'first' && items[0]) || (to === 'last' && items[items.length - 1]) || el);
  // Only now take the old menu away: focus has already moved, so it never falls back to the page in between.
  if (before) before.drop.remove();
  closeContextMenu();
}

// Never past the window: hang from the title's left edge, flip to its right edge if that does not fit,
// then slide inside. A menu taller than the window scrolls.
function place() {
  const { drop, index } = open;
  const r = titles[index].el.getBoundingClientRect();
  const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
  const top = Math.round(r.bottom) + 1;
  drop.style.maxHeight = Math.max(48, vh - top - EDGE) + 'px';
  drop.style.left = '0';   // measure it at its natural width, not squeezed against the right edge
  const w = drop.offsetWidth;
  let left = r.left;
  if (left + w > vw - EDGE) left = r.right - w;
  drop.style.left = Math.round(Math.max(EDGE, Math.min(left, vw - w - EDGE))) + 'px';
  drop.style.top = top + 'px';
}

function hide(toTitle) {
  if (!open) return;
  const { index, drop } = open;
  if (toTitle) focus(titles[index].el);
  open = null;
  drop.remove();
  titles[index].el.setAttribute('aria-expanded', 'false');
}

// Hands the keyboard back to whatever had it before the menu bar, so Space plays the timeline again.
function release() {
  const back = returnFocus;
  returnFocus = null;
  if (back && back.isConnected) back.focus({ preventScroll: true });
  if (bar.contains(document.activeElement)) document.activeElement.blur();
}

function choose(item) {
  if (item.disabled) return;
  const id = item.dataset.cmd;
  hide();
  release();
  run(id);
}

function onKey(e) {
  const at = titleIndex(document.activeElement);
  if (!open && at < 0) return;
  if (e.key === 'Tab') { hide(true); return; }   // focus moves on from the title, as it would from any button
  // Nothing in the app may react to a key while the menu bar has it.
  e.stopPropagation();
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
  const letter = plain && e.key.length === 1 && e.key !== ' ' ? e.key.toLowerCase() : '';
  const n = titles.length;

  if (!open) {
    // A title has focus and its menu is closed.
    if (!plain) return;
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: n - 1 }[e.key];
    if (to !== undefined) {
      const next = titles[(to + n) % n].el;
      titles.forEach((t) => { t.el.tabIndex = t.el === next ? 0 : -1; });
      focus(next);
    } else if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') show(at, 'first');
    else if (e.key === 'ArrowUp') show(at, 'last');
    else if (e.key === 'Escape') release();
    else if (letter) {
      const i = titles.findIndex((t) => t.menu.label.toLowerCase().startsWith(letter));
      if (i >= 0) show(i, 'first');
    } else return;
    e.preventDefault();
    return;
  }

  if (/^F\d+$/.test(e.key)) return;   // leave reload and the like to the browser
  e.preventDefault();
  const items = enabledItems(open.drop);
  const cur = items.indexOf(document.activeElement);
  const last = items.length - 1;
  if (e.key === 'ArrowDown') focus(items[cur < last ? cur + 1 : 0]);
  else if (e.key === 'ArrowUp') focus(items[cur > 0 ? cur - 1 : last]);
  else if (e.key === 'Home' || e.key === 'PageUp') focus(items[0]);
  else if (e.key === 'End' || e.key === 'PageDown') focus(items[last]);
  else if (e.key === 'ArrowLeft') show((open.index + n - 1) % n, 'first');
  else if (e.key === 'ArrowRight') show((open.index + 1) % n, 'first');
  else if (e.key === 'Enter' || e.key === ' ') { if (cur >= 0) choose(items[cur]); else focus(items[0]); }
  else if (e.key === 'Escape') hide(true);
  else if (letter) {
    // The next item down that starts with the letter, wrapping round.
    const order = items.slice(cur + 1).concat(items.slice(0, cur + 1));
    focus(order.find((it) => it.querySelector('.menu-label').textContent.toLowerCase().startsWith(letter)));
  }
}
