// Small shared UI pieces: toasts, modal dialogs, pop-up menus, and saving files.

const $ = (s) => document.querySelector(s);

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c);
  return el;
}

// ---------- toasts ----------
export function toast(msg, opts = {}) {
  const el = h('div', { class: 'toast' + (opts.error ? ' err' : ''), text: msg });
  $('#toasts').append(el);
  setTimeout(() => el.remove(), opts.ms || (opts.error ? 6500 : 3200));
}

// ---------- modals ----------
const modals = [];
export function openModal({ title, body, actions = [], wide = false, dismissable = true, onClose }) {
  const lastFocus = document.activeElement;
  const actionsEl = h('div', { class: 'modal-actions' });
  const bodyEl = h('div', { class: 'modal-body' });
  bodyEl.style.display = 'grid';
  bodyEl.style.gap = '12px';
  const box = h('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('h3', { text: title }), bodyEl, actionsEl);
  const back = h('div', { class: 'modal-back' }, box);
  const api = {
    el: box, body: bodyEl, dismissable, closed: false,
    setBody(content) {
      bodyEl.textContent = '';
      for (const c of [content].flat()) {
        if (c == null) continue;
        bodyEl.append(typeof c === 'string' ? h('p', { text: c }) : c);
      }
    },
    setActions(list) {
      actionsEl.textContent = '';
      for (const a of list) {
        actionsEl.append(h('button', {
          type: 'button', class: a.primary ? 'primary-btn' : 'ghost-btn', text: a.label, disabled: !!a.disabled,
          onclick: () => a.onClick(api),
        }));
      }
    },
    close(result) {
      if (api.closed) return;
      api.closed = true;
      back.remove();
      modals.splice(modals.indexOf(api), 1);
      if (lastFocus && lastFocus.focus) lastFocus.focus();
      if (onClose) onClose(result);
    },
  };
  api.setBody(body);
  api.setActions(actions);
  back.addEventListener('pointerdown', (e) => { if (e.target === back && api.dismissable) api.close(); });
  $('#modal-root').append(back);
  modals.push(api);
  const first = actionsEl.querySelector('.primary-btn') || actionsEl.querySelector('button');
  if (first) first.focus();
  return api;
}
export const modalOpen = () => modals.length > 0;
export function closeTopModal() {
  const m = modals[modals.length - 1];
  if (!m) return false;
  if (m.dismissable) m.close();
  return true;
}
export function confirmDialog(title, text, okLabel = 'OK', cancelLabel = 'Cancel') {
  return new Promise((resolve) => {
    openModal({
      title, body: text, onClose: (r) => resolve(r === true),
      actions: [
        { label: cancelLabel, onClick: (m) => m.close(false) },
        { label: okLabel, primary: true, onClick: (m) => m.close(true) },
      ],
    });
  });
}

// ---------- pop-up menu ----------
// items: { label, kbd?, disabled?, swatch? (a CSS colour chip), action } or 'sep'.
// Opens with the first usable item focused; arrows, Home/End, Enter, Escape work; focus returns on close.
const menuEl = () => $('#ctx-menu');
let menuReturn = null;
export function showMenu(x, y, items) {
  const el = menuEl();
  if (el.hidden) menuReturn = document.activeElement;
  el.textContent = '';
  for (const it of items) {
    if (it === 'sep') { el.append(h('hr')); continue; }
    el.append(h('button', {
      type: 'button', role: 'menuitem', disabled: !!it.disabled,
      onclick: () => { closeMenu(); it.action(); },
    }, h('span', {}, it.swatch ? h('i', { class: 'swatch', style: `background:${it.swatch}` }) : null, it.label), it.kbd ? h('kbd', { text: it.kbd }) : null));
  }
  el.hidden = false;
  const r = el.getBoundingClientRect();
  el.style.left = Math.max(6, Math.min(x, window.innerWidth - r.width - 6)) + 'px';
  el.style.top = Math.max(6, Math.min(y, window.innerHeight - r.height - 6)) + 'px';
  const first = el.querySelector('button:not(:disabled)');
  if (first) first.focus({ preventScroll: true });
}
export function closeMenu() {
  const el = menuEl();
  if (el.hidden) return false;
  el.hidden = true;
  if (menuReturn && menuReturn.isConnected && menuReturn !== document.body) menuReturn.focus({ preventScroll: true });
  else if (document.activeElement && el.contains(document.activeElement)) document.activeElement.blur();
  menuReturn = null;
  return true;
}
window.addEventListener('pointerdown', (e) => { if (!e.target.closest('#ctx-menu')) closeMenu(); }, true);
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);
window.addEventListener('contextmenu', (e) => { if (e.target.closest && e.target.closest('#ctx-menu')) e.preventDefault(); });
window.addEventListener('keydown', (e) => {
  const el = menuEl();
  if (!el || el.hidden) return;
  const items = [...el.querySelectorAll('button:not(:disabled)')];
  const i = items.indexOf(document.activeElement);
  const go = (n) => { e.preventDefault(); e.stopPropagation(); if (items.length) items[(n + items.length) % items.length].focus(); };
  if (e.key === 'ArrowDown') go(i + 1);
  else if (e.key === 'ArrowUp') go(i < 0 ? items.length - 1 : i - 1);
  else if (e.key === 'Home') go(0);
  else if (e.key === 'End') go(items.length - 1);
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); }
  else if (e.key === 'Tab') { e.preventDefault(); closeMenu(); }
  else if (e.key !== 'Enter' && e.key !== ' ') e.stopPropagation();   // other keys never reach the editor's shortcuts
}, true);

// ---------- saving files ----------
// On claude.ai a page may only save a file through the downloads capability; elsewhere a plain
// download link works.
const inClaude = () => !!(window.claude && window.claude.use);
let downloadsP = null;
function getDownloads() {
  if (!inClaude()) return Promise.resolve(null);
  return (downloadsP ||= Promise.resolve(window.claude.use('downloads')).catch(() => null));
}
export const warmDownloads = () => { getDownloads(); };

// Resolves to 'saved', 'declined', 'busy' or 'unavailable'.
export async function saveFile(filename, data) {
  if (!inClaude()) {
    try {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: filename });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      return 'saved';
    } catch { return 'unavailable'; }
  }
  const d = await Promise.race([getDownloads(), new Promise((r) => setTimeout(() => r('wait'), 8000))]);
  if (!d || d === 'wait') return 'unavailable';
  try {
    await d.save({ filename, data });
    return 'saved';
  } catch (e) {
    if (e && e.code === 'declined') return 'declined';
    if (e && e.code === 'rate_limited') return 'busy';
    console.warn('Save failed', e);
    return 'unavailable';
  }
}
// ---------- choosing where a file is saved ----------
// Chrome and Edge can ask for a folder and a name up front and hand back the file to write into. Other
// browsers, and a page shown inside another site, cannot: the video is then built first and downloaded.
export const canPickSaveFile = () => !inClaude() && typeof window.showSaveFilePicker === 'function';
// Resolves to a file handle, 'cancelled' (the chooser was closed), or null (not possible in this view).
// The browser reopens the chooser in the folder used last time.
export async function pickSaveFile(suggestedName, description, accept) {
  if (!canPickSaveFile()) return null;
  try {
    return await window.showSaveFilePicker({ id: 'cutroom-export', startIn: 'videos', suggestedName, types: [{ description, accept }] });
  } catch (e) {
    if (e && e.name === 'AbortError') return 'cancelled';
    console.warn('The folder chooser is not available here', e);
    return null;
  }
}

export const safeName = (s) => (String(s || 'cut').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'cut');
