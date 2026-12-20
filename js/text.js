// Text clips: fonts, layout, drawing (with the typewriter reveal) and creation.
//
// Everything is worked out in sequence pixels and nothing depends on the canvas being drawn to, so the
// Program monitor and the exporter get the same picture. A text is measured once and the result is kept;
// drawing a frame only reads it.

import { state, emit, EPS, uid, q, clipEnd, TEXT_DEFAULTS } from './store.js';
import { setTextRenderer } from './compose.js';
import { requestDraw } from './player.js';
import * as ed from './edits.js';

// ---------- fonts ----------
const SERIF = 'Georgia, "Times New Roman", serif';
const SANS = 'Arial, Helvetica, sans-serif';
const MONO = '"Courier New", Courier, monospace';
const web = (name, group, fallback, spec = '') => ({ name, group, source: 'web', fallback, spec });
const sys = (name, fallback) => ({ name, group: 'System', source: 'system', fallback });

// The built-in choices. Web fonts come from Google Fonts the first time they are used; `spec` asks for
// the optical-size axis where a family has one, so titles get its display cut.
export const FONTS = [
  web('Cormorant Garamond', 'Serif', SERIF),
  web('Playfair Display', 'Serif', SERIF),
  web('Bodoni Moda', 'Serif', SERIF, ':opsz,wght@6..96,400'),
  web('Instrument Serif', 'Serif', SERIF),
  web('DM Serif Display', 'Serif', SERIF),
  web('Fraunces', 'Serif', SERIF, ':opsz,wght@9..144,400'),
  web('Inter', 'Sans', SANS),
  web('Montserrat', 'Sans', SANS),
  web('Poppins', 'Sans', SANS),
  web('Work Sans', 'Sans', SANS),
  web('Bebas Neue', 'Display', SANS),
  web('Oswald', 'Display', SANS),
  sys('Georgia', SERIF),
  sys('Arial', SANS),
  sys('Courier New', MONO),
];

const LOAD_MS = 10000;            // give up on a web font after this long; it is tried again when asked for again
const measure = document.createElement('canvas').getContext('2d');
const NATIVE_SPACING = 'letterSpacing' in measure;
const status = new Map();         // font name -> 'loading' | 'ready' | 'failed'
const imported = new Map();       // family name -> FontFace, for fonts added from files
const sheets = new Map();         // web font name -> Promise<boolean> for its stylesheet
const byText = new WeakMap();     // text object -> the values it was measured with, and the layout
const shared = new Map();         // signature -> layout, so equal texts (and texts restored by undo) measure once
let fontEpoch = 0;                // bumps when a font arrives; layouts measured before that are stale

const builtIn = (name) => FONTS.find((f) => f.name === name);
const quoted = (name) => `"${String(name).replace(/["\\]/g, '')}"`;
const fontCss = (name, px) => `400 ${px}px ${quoted(name)}, ${builtIn(name)?.fallback || SERIF}`;

// A font arrived: measured layouts are stale, the monitor should repaint, font lists should refresh.
function fontsChanged() {
  fontEpoch++;
  shared.clear();
  requestDraw();
  emit('fonts');
}

const timeout = (promise, ms) => Promise.race([promise, new Promise((r) => setTimeout(() => r(null), ms))]);

function stylesheet(font) {
  let p = sheets.get(font.name);
  if (p) return p;
  p = new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = `https://fonts.googleapis.com/css2?family=${font.name.replace(/ /g, '+')}${font.spec}&display=swap`;
    // A stylesheet that did not arrive is forgotten, so the next request fetches it again.
    const fail = () => { link.remove(); sheets.delete(font.name); resolve(false); };
    const timer = setTimeout(fail, LOAD_MS);
    link.onload = () => { clearTimeout(timer); resolve(true); };
    link.onerror = () => { clearTimeout(timer); fail(); };
    document.head.append(link);
  });
  sheets.set(font.name, p);
  return p;
}

// True when a font that is neither built in nor imported is installed on this computer: text set in it
// then measures differently from the fallback it would otherwise get.
function installed(name) {
  const probe = 'mmmmmmmmmmlliWQ@#0123456789';
  const width = (font) => { measure.font = font; return measure.measureText(probe).width; };
  return width(`72px ${quoted(name)}, monospace`) !== width('72px monospace') || width(`72px ${quoted(name)}, serif`) !== width('72px serif');
}

// Resolves to { ok, fresh }: whether the font can be drawn with, and whether a file was fetched for it just now.
async function loadFont(name, sample) {
  await restored;
  if (imported.has(name)) return { ok: true, fresh: false };
  const font = builtIn(name);
  if (!font) return { ok: installed(name), fresh: false };
  if (font.source === 'system') return { ok: true, fresh: false };
  if (!(await stylesheet(font))) return { ok: false, fresh: false };
  // A web font is split by alphabet; the sample makes sure the parts this text needs are fetched.
  const css = `400 48px ${quoted(name)}`, text = sample || 'Aa';
  const had = document.fonts.check(css, text);
  const faces = await timeout(document.fonts.load(css, text), LOAD_MS);
  const ok = !!faces && faces.length > 0 && faces.every((f) => f.status === 'loaded');
  return { ok, fresh: ok && !had };
}

// Loads a font and resolves to true once text can be drawn with it (false if it cannot be had, for
// example offline; the text then shows in a substitute). The monitor repaints when the font arrives.
// `sample` is text that will be set in it.
export async function ensureFont(name, sample = '') {
  name = String(name);
  if (!status.has(name)) status.set(name, 'loading');
  let res = { ok: false, fresh: false };
  try { res = await loadFont(name, sample); } catch { /* treated as not available */ }
  const next = res.ok ? 'ready' : 'failed';
  const changed = status.get(name) !== next;
  status.set(name, next);
  if (changed || res.fresh) fontsChanged();
  return res.ok;
}

// 'ready', 'loading' or 'failed' (not loaded: text set in it shows in a substitute font).
export const fontStatus = (name) => status.get(name) || 'loading';

// Every font on offer: imported files first, then the built-in list. [{ name, group, source }]
export function listFonts() {
  const own = [...imported.keys()].sort((a, b) => a.localeCompare(b)).map((name) => ({ name, group: 'Your fonts', source: 'file' }));
  return own.concat(FONTS.filter((f) => !imported.has(f.name)).map(({ name, group, source }) => ({ name, group, source })));
}

// Resolves once every font used by the project's text clips is loaded, so an export never draws in a substitute.
export async function fontsReady(project = state.project) {
  const need = new Map();
  for (const c of project.clips) if (c.text) need.set(c.text.font, (need.get(c.text.font) || '') + c.text.content);
  await Promise.all([...need].map(([name, sample]) => ensureFont(name, sample)));
}

// Other alphabets of a web font load by themselves the first time they are drawn.
if (document.fonts && document.fonts.addEventListener) {
  document.fonts.addEventListener('loadingdone', (e) => {
    if (!e.fontfaces || !e.fontfaces.length) return;
    for (const face of e.fontfaces) {
      const name = face.family.replace(/["']/g, '');
      if (status.has(name)) status.set(name, 'ready');
    }
    fontsChanged();
  });
}
window.addEventListener('online', () => { for (const [name, st] of status) if (st === 'failed') ensureFont(name); });

// ---------- font files ----------
// Adds a TTF, OTF, WOFF or WOFF2 file as a font and keeps it in this browser, so it is back after a reload.
// Resolves to { name, persisted } (persisted is false when this browser will not store it), or null if the
// file is not a usable font.
export async function importFontFile(file) {
  let bytes;
  try { bytes = await file.arrayBuffer(); } catch { return null; }
  if (!FONT_MAGIC.includes(bytes.byteLength >= 4 ? new DataView(bytes).getUint32(0) : 0)) return null;
  const name = cleanName((await familyName(bytes)) || String(file.name).replace(/\.[^.]+$/, ''));
  if (!name || !(await addFace(name, bytes))) return null;
  const persisted = (await tx('readwrite', (s) => s.put({ name, file: file.name, bytes }))) !== null;
  fontsChanged();
  return { name, persisted };
}

// How a font file starts: TrueType, OpenType ("OTTO"), old Mac TrueType ("true"), WOFF, WOFF2.
const FONT_MAGIC = [0x00010000, 0x4f54544f, 0x74727565, 0x774f4646, 0x774f4632];
const cleanName = (s) => String(s).replace(/["\\\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);

async function addFace(name, bytes) {
  let face;
  // Some browsers read the name as CSS and want unusual names in quotes; others take it as written.
  try { face = new FontFace(name, bytes); } catch { try { face = new FontFace(quoted(name), bytes); } catch { return false; } }
  try { await face.load(); } catch { return false; }
  if (imported.has(name)) document.fonts.delete(imported.get(name));
  document.fonts.add(face);
  imported.set(name, face);
  status.set(name, 'ready');
  return true;
}

// The name a font file gives itself: its family, plus the style when that is not Regular ("Ogg",
// "Ogg Bold"), so each file gets its own entry. Null when the file's name table cannot be read here
// (WOFF2 is compressed in a way browsers do not expose), and the caller falls back to the file name.
async function familyName(buf) {
  try {
    const dv = new DataView(buf);
    const magic = dv.getUint32(0);
    const NAME = 0x6e616d65;
    let table = null;
    if (magic === 0x774f4646) { // WOFF: each table is compressed on its own
      for (let i = 0, n = dv.getUint16(12); i < n; i++) {
        const o = 44 + i * 20;
        if (dv.getUint32(o) !== NAME) continue;
        const packed = new Uint8Array(buf, dv.getUint32(o + 4), dv.getUint32(o + 8));
        table = packed.length < dv.getUint32(o + 12) ? await inflate(packed) : packed;
      }
    } else if (magic !== 0x774f4632) { // TrueType or OpenType: tables as they are
      for (let i = 0, n = dv.getUint16(4); i < n; i++) {
        const o = 12 + i * 16;
        if (dv.getUint32(o) === NAME) table = new Uint8Array(buf, dv.getUint32(o + 8), dv.getUint32(o + 12));
      }
    }
    if (!table) return null;
    const family = nameRecord(table, 1);
    const style = nameRecord(table, 2);
    return family ? family + (style && !/^regular$/i.test(style) ? ' ' + style : '') : null;
  } catch { return null; }
}
async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
// One string from a name table, preferring the Windows English record, then any Unicode one, then Mac.
function nameRecord(table, id) {
  const dv = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const strings = dv.getUint16(4);
  let best = null, bestRank = 0;
  for (let i = 0, n = dv.getUint16(2); i < n; i++) {
    const o = 6 + i * 12;
    if (dv.getUint16(o + 6) !== id) continue;
    const platform = dv.getUint16(o), lang = dv.getUint16(o + 4);
    const rank = platform === 3 ? (lang === 0x409 ? 4 : 3) : platform === 0 ? 2 : platform === 1 && lang === 0 ? 1 : 0;
    if (rank <= bestRank) continue;
    const raw = table.subarray(strings + dv.getUint16(o + 10), strings + dv.getUint16(o + 10) + dv.getUint16(o + 8));
    best = new TextDecoder(platform === 1 ? 'macintosh' : 'utf-16be').decode(raw);
    bestRank = rank;
  }
  return best;
}

// Imported fonts live in their own small database in this browser. Every step tolerates storage being off.
let dbPromise = null;
function db() {
  return (dbPromise ||= new Promise((resolve) => {
    try {
      const req = indexedDB.open('cutroom-fonts', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('fonts', { keyPath: 'name' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  }));
}
// Resolves to the request's result, or null when the database is not usable.
async function tx(mode, fn) {
  const d = await db();
  if (!d) return null;
  return new Promise((resolve) => {
    try {
      const t = d.transaction('fonts', mode);
      const req = fn(t.objectStore('fonts'));
      t.oncomplete = () => resolve(req.result);
      t.onerror = t.onabort = () => resolve(null);
    } catch { resolve(null); }
  });
}
// Brings back the fonts imported in earlier visits. Everything that loads fonts waits for this first.
const restored = (async () => {
  const saved = await tx('readonly', (s) => s.getAll());
  if (!saved || !saved.length) return;
  await Promise.all(saved.map((rec) => addFace(rec.name, rec.bytes)));
  if (imported.size) fontsChanged();
})();

// ---------- layout ----------
const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
// Without Intl.Segmenter: a base character with its accents, skin tone, and anything joined to it.
const CLUSTER = /\P{M}[\p{M}\u{1F3FB}-\u{1F3FF}]*(?:\u200D\P{M}[\p{M}\u{1F3FB}-\u{1F3FF}]*)*/gu;

// Where each character of a line ends in its string. A character is what a reader sees as one: an
// accented letter or an emoji built from several code points counts once and is never split.
function characterEnds(text) {
  const ends = [];
  if (segmenter) for (const s of segmenter.segment(text)) ends.push(s.index + s.segment.length);
  else for (const m of text.matchAll(CLUSTER)) ends.push(m.index + m[0].length);
  return ends;
}

function buildLayout(t, scale) {
  const px = Math.round(t.size * scale * 1000) / 1000;
  const spacing = (t.tracking / 1000) * px;   // letter spacing is in thousandths of the font size
  const font = fontCss(t.font, px);
  measure.font = font;
  if (NATIVE_SPACING) measure.letterSpacing = spacing + 'px';
  const fm = measure.measureText('Hg');
  const asc = fm.fontBoundingBoxAscent ?? px * 0.8, desc = fm.fontBoundingBoxDescent ?? px * 0.2;
  const lh = px * t.lineHeight;
  let w = 1, total = 0;
  const lines = String(t.content).split('\n').map((text) => {
    const ends = characterEnds(text), n = ends.length;
    const line = { text, w: 0, n, ends, chars: null, xs: null, part: '', partN: -1 };
    // Spacing sits between characters, not after the last one, so a spaced-out line still centres.
    if (NATIVE_SPACING) line.w = measure.measureText(text).width - (n ? spacing : 0);
    else {
      line.w = measure.measureText(text).width + spacing * Math.max(0, n - 1);
      if (spacing) {
        // No letter spacing in this browser's canvas: place each character by hand, measured here once.
        line.chars = ends.map((end, k) => text.slice(k ? ends[k - 1] : 0, end));
        line.xs = ends.map((end, k) => (k ? measure.measureText(text.slice(0, ends[k - 1])).width : 0) + k * spacing);
      }
    }
    line.w = Math.max(0, line.w);
    w = Math.max(w, line.w);
    total += n;
    return line;
  });
  const h = lh * lines.length;
  // `base` is the first baseline, measured from the block's centre: each line box centres the font's
  // ascent-to-descent height, as a line of text on a web page does.
  return { lines, lh, w, h, px, font, spacing, spacingCss: spacing + 'px', asc, desc, base: -h / 2 + (lh - asc - desc) / 2 + asc, total };
}

// The measured text of a clip, in sequence pixels (shared and cached: do not change it):
// { lines: [{ text, w, n }], lh, w, h, px, font, spacing, asc, desc, base, total }
// w/h = size of the block, lh = line height, px = font size after the clip's scale, font = CSS font,
// spacing = letter spacing in pixels, total = number of characters the typewriter reveals.
export function layoutText(clip) {
  const t = clip.text, scale = clip.scale || 1;
  let e = byText.get(t);
  if (e && e.epoch === fontEpoch && e.content === t.content && e.font === t.font && e.size === t.size
    && e.scale === scale && e.lineHeight === t.lineHeight && e.tracking === t.tracking) return e.layout;
  if (!status.has(t.font)) ensureFont(t.font, t.content);
  const key = `${t.font}\n${t.size * scale}\n${t.lineHeight}\n${t.tracking}\n${t.content}`;
  let layout = shared.get(key);
  if (!layout) {
    if (shared.size > 400) shared.clear();
    layout = buildLayout(t, scale);
    shared.set(key, layout);
  }
  if (!e) byText.set(t, e = {});
  e.epoch = fontEpoch; e.content = t.content; e.font = t.font; e.size = t.size;
  e.scale = scale; e.lineHeight = t.lineHeight; e.tracking = t.tracking; e.layout = layout;
  return layout;
}

// The text block in the frame: centre, size, rotation, exactly as drawn. For the selection box and for
// editing on the picture. `pad` is how far the background box, if any, reaches beyond the block.
export function textBox(clip, W, H) {
  const L = layoutText(clip);
  return {
    cx: W / 2 + (clip.x || 0), cy: H / 2 + (clip.y || 0), w: L.w, h: L.h, rot: clip.rot || 0,
    pad: clip.text.box ? clip.text.box.pad * (clip.scale || 1) : 0,
  };
}

// For edits that change how big a text is (its words, font, size, spacing): keeps the text where the eye
// expects it, as a desktop editor does. The first line stays on its baseline, and the left edge of
// left-aligned text, the right edge of right-aligned text or the middle of centred text stays put.
// Call before the change; call the function it returns after the change.
export function pinText(clip) {
  const before = layoutText(clip);
  return () => {
    const after = layoutText(clip);
    const grown = after.w - before.w;
    const dx = clip.text.align === 'left' ? grown / 2 : clip.text.align === 'right' ? -grown / 2 : 0;
    const dy = before.base - after.base;
    if (!dx && !dy) return;
    const r = ((clip.rot || 0) * Math.PI) / 180;
    clip.x += dx * Math.cos(r) - dy * Math.sin(r);
    clip.y += dx * Math.sin(r) + dy * Math.cos(r);
  };
}

// ---------- drawing ----------
const SHADOW = 'rgba(0, 0, 0, 0.5)';

// The first n characters of a line. Kept on the line, so a held frame does not build the string again.
function partOf(line, n) {
  if (line.partN !== n) { line.partN = n; line.part = line.text.slice(0, line.ends[n - 1]); }
  return line.part;
}

// Draws the first `shown` characters, as outline or as fill. Every line stays where the full text puts it.
function drawLines(g, L, align, shown, outline) {
  const lines = L.lines;
  for (let i = 0; i < lines.length && shown > 0; i++) {
    const line = lines[i];
    const n = Math.min(shown, line.n);
    shown -= line.n;
    if (!n) continue;
    const x = align === 'left' ? -L.w / 2 : align === 'right' ? L.w / 2 - line.w : -line.w / 2;
    const y = L.base + L.lh * i;
    if (line.xs) {
      for (let k = 0; k < n; k++) {
        if (outline) g.strokeText(line.chars[k], x + line.xs[k], y); else g.fillText(line.chars[k], x + line.xs[k], y);
      }
    } else {
      const s = n >= line.n ? line.text : partOf(line, n);
      if (outline) g.strokeText(s, x, y); else g.fillText(s, x, y);
    }
  }
}

function roundedRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

function paint(g, clip, L, localT, W, H) {
  const t = clip.text, scale = clip.scale || 1;
  g.translate(W / 2 + (clip.x || 0), H / 2 + (clip.y || 0));
  if (clip.rot) g.rotate((clip.rot * Math.PI) / 180);
  if (t.box) {
    const pad = t.box.pad * scale, bw = L.w + pad * 2, bh = L.h + pad * 2;
    g.fillStyle = t.box.color;
    roundedRect(g, -bw / 2, -bh / 2, bw, bh, Math.min(L.px * 0.12, bw / 2, bh / 2));
    g.fill();
  }
  // Typewriter: the whole text is laid out; only how much of it is drawn changes.
  const shown = t.typewriter > 0 ? Math.floor(L.total * Math.min(1, Math.max(0, localT) / t.typewriter) + 1e-6) : L.total;
  if (shown <= 0) return;
  g.font = L.font;
  g.textBaseline = 'alphabetic';
  g.textAlign = 'left';
  g.direction = 'ltr';
  if (NATIVE_SPACING) g.letterSpacing = L.spacingCss;
  if (t.shadow) {
    // Canvas shadows ignore the drawing scale, so size them by hand: the same look at any output size.
    const m = g.getTransform();
    const k = Math.hypot(m.a, m.b) * L.px;
    g.shadowColor = SHADOW; g.shadowBlur = k * 0.1; g.shadowOffsetX = 0; g.shadowOffsetY = k / 30;
  }
  if (t.stroke && t.stroke.width > 0) {
    // The outline goes under the fill, and is twice as wide as asked: the inner half is covered.
    g.lineJoin = 'round';
    g.lineWidth = t.stroke.width * scale * 2;
    g.strokeStyle = t.stroke.color;
    drawLines(g, L, t.align, shown, true);
    g.shadowColor = 'transparent';
  }
  g.fillStyle = t.color;
  drawLines(g, L, t.align, shown, false);
}

// A see-through clip with an outline, a shadow or a background is drawn whole on a spare canvas and
// faded as one picture; drawn straight, its parts would show through each other. The spare canvas
// covers only the part of the frame the text can reach.
let spare = null, spareCtx = null;
function paintFaded(g, clip, L, localT, W, H) {
  const t = clip.text, scale = clip.scale || 1;
  // How far ink can reach beyond the block: padding, outline, then shadow and overhanging letters.
  const reach = (t.box ? t.box.pad * scale : 0) + (t.stroke ? t.stroke.width * scale : 0) + L.px * 0.5 + Math.max(0, (L.asc + L.desc - L.lh) / 2);
  const hw = L.w / 2 + reach, hh = L.h / 2 + reach;
  const base = g.getTransform();
  const m = base.translate(W / 2 + (clip.x || 0), H / 2 + (clip.y || 0)).rotate(clip.rot || 0);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < 4; i++) {
    const px = i & 1 ? hw : -hw, py = i & 2 ? hh : -hh;
    const x = m.a * px + m.c * py + m.e, y = m.b * px + m.d * py + m.f;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  const w = Math.min(g.canvas.width, Math.ceil(x1)) - x0, h = Math.min(g.canvas.height, Math.ceil(y1)) - y0;
  if (w <= 0 || h <= 0) return;
  if (!spare) { spare = document.createElement('canvas'); spareCtx = spare.getContext('2d'); }
  // The spare canvas only ever grows, so a title that moves or changes does not reallocate it each frame.
  if (spare.width < w || spare.height < h) { spare.width = Math.max(spare.width, w); spare.height = Math.max(spare.height, h); }
  else spareCtx.clearRect(0, 0, w, h);
  spareCtx.save();
  spareCtx.setTransform(base.a, base.b, base.c, base.d, base.e - x0, base.f - y0);
  paint(spareCtx, clip, L, localT, W, H);
  spareCtx.restore();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.drawImage(spare, 0, 0, w, h, x0, y0, w, h);
}

// Draws a text clip into a context that already has the clip's opacity set. localT is seconds since the
// clip started; with typewriter > 0 the characters appear one by one, evenly, over that many seconds.
export function drawTextClip(g, clip, localT, W, H) {
  const t = clip.text;
  const L = layoutText(clip);
  if (g.globalAlpha < 1 && g.canvas && (t.box || t.shadow || (t.stroke && t.stroke.width > 0))) paintFaded(g, clip, L, localT, W, H);
  else paint(g, clip, L, localT, W, H);
}
setTextRenderer(drawTextClip);

// ---------- new text ----------
const copyLook = ({ content, ...look }) => ({ ...look, stroke: look.stroke ? { ...look.stroke } : null, box: look.box ? { ...look.box } : null });
let lastLook = null;   // the look of the text styled last in this session

// Call after the person changes how a text looks: the next new text starts from that look.
export function rememberTextStyle(text) { lastLook = copyLook(text); }

// What a new text at `start` looks like: the look used last in this session; before any, the look of the
// text clip just before it on the timeline (else the first one), so a project keeps its style.
function startingLook(start) {
  if (lastLook) return copyLook(lastLook);
  const texts = state.project.clips.filter((c) => c.text).sort((a, b) => a.start - b.start);
  const near = texts.filter((c) => c.start <= start + EPS).pop() || texts[0];
  return near ? copyLook(near.text) : {};
}

// Adds a text clip at the playhead on the lowest video track above V1 that is free there (five seconds
// long). seqX/seqY are where its centre goes, in sequence pixels. Returns the new clip, or null when no
// track is free; the caller selects it and commits.
export function addTextClip(seqX, seqY, content = TEXT_DEFAULTS.content) {
  const p = state.project;
  const start = q(state.playhead), dur = q(5);
  const free = (tr) => !tr.locked && !ed.onTrack(tr.id).some((c) => c.start < start + dur - EPS && clipEnd(c) > start + EPS);
  const videoTracks = p.tracks.filter((tr) => tr.kind === 'video').reverse();
  const track = videoTracks.slice(1).find(free) || videoTracks.find(free);
  if (!track) return null;
  const clip = {
    id: uid(), mediaId: null, trackId: track.id, start, in: 0, dur, linkId: null, vol: 1, mute: false,
    fit: 'fit', scale: 1, x: seqX - p.seq.width / 2, y: seqY - p.seq.height / 2, key: null, rot: 0, opacity: 1,
    enabled: true, label: null, name: null, text: { ...TEXT_DEFAULTS, ...startingLook(start), content: String(content) },
  };
  p.clips.push(clip);
  return clip;
}
