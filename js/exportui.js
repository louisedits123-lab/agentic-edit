// The export dialog, laid out like a desktop editor's: the frame at the playhead and the range on the
// left, settings and warnings on the right, a summary and the buttons along the bottom. The same frame
// then shows progress, and at the end the finished video with a Save button.

import { state, on, tc, seqDuration } from './store.js';
import { rt, isPreviewCopy, loadMB } from './media.js';
import { pause, audioTrackAudible } from './player.js';
import { markedRange } from './trims.js';
import { run } from './commands.js';
import { renderSequence, ExportCancelled } from './exporter.js';
import { openModal, toast, saveFile, safeName, canPickSaveFile, pickSaveFile, h } from './ui.js';
import { trapFocus } from './shortcuts.js';

// The exporter's own numbers, repeated here to estimate before rendering: bits per pixel for each
// quality, kept between 1.5 and 80 Mbit/s, plus 192 kbit/s of sound.
const QUALITIES = [['standard', 'Standard', 0.07], ['high', 'High', 0.12], ['max', 'Maximum', 0.2]];
const AUDIO_BPS = 192000;
const LONG = 20 * 60;   // seconds; a longer export gets the memory warning
const EPS = 1e-6;
const CODECS = { avc: 'H.264', vp9: 'VP9', vp8: 'VP8', av1: 'AV1', aac: 'AAC', opus: 'Opus', vorbis: 'Vorbis' };
const SAVE_TEXT = {
  saved: 'Saved. Check your downloads.',
  declined: 'Not saved. Press Save video to try again.',
  busy: 'A save is already open. Try again in a moment.',
  unavailable: 'Saving files is not available in this view. Open the editor on claude.ai in a desktop browser to save the video.',
};
const WARN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4 2.5 20h19z"/><path d="M12 10v4.5M12 17.4v.1"/></svg>';
const FAILED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg>';
const DONE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

const videoBps = (w, hgt, fps, bpp) => Math.min(80e6, Math.max(1.5e6, w * hgt * fps * bpp));
const rateText = (bps) => (bps / 1e6).toFixed(1) + ' Mbit/s';
function sizeText(bytes) {
  const mb = bytes / 1048576;
  if (mb >= 999.5) return (mb / 1024).toFixed(1) + ' GB';
  return (mb < 9.95 ? mb.toFixed(1) : Math.round(mb)) + ' MB';
}
const clock = (sec) => { const s = Math.max(0, Math.round(sec)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const some = (names, max = 3) => names.slice(0, max).join(', ') + (names.length > max ? ` and ${names.length - max} more` : '');

// Frame sizes on offer. A 16:9 sequence gets the usual three; any other shape gets a half-size copy.
function sizeChoices(seq) {
  const W = seq.width & ~1, H = seq.height & ~1;
  const list = [{ value: 'match', w: W, h: H, label: `Match sequence · ${W}×${H}` }];
  if (seq.width * 9 === seq.height * 16) {
    for (const [w, hgt, name] of [[1920, 1080, 'Full HD'], [1280, 720, 'HD'], [3840, 2160, '4K']]) list.push({ value: `${w}x${hgt}`, w, h: hgt, label: `${name} · ${w}×${hgt}` });
  } else {
    const w = (W / 2) & ~1, hgt = (H / 2) & ~1;
    list.push({ value: 'half', w, h: hgt, label: `Half size · ${w}×${hgt}` });
  }
  return list;
}

// What the exporter will make of a range ([from, to], or null for the whole sequence), worked out the
// way it does: disabled clips are dropped, and the file ends with the last clip inside the range.
function survey(range) {
  const p = state.project;
  const from = range ? range[0] : 0;
  const clips = p.clips.filter((c) => c.enabled !== false && (!range || (c.start < range[1] - EPS && c.start + c.dur > from + EPS)));
  const end = clips.reduce((t, c) => Math.max(t, c.start + c.dur), from);
  const to = range ? Math.min(range[1], end) : end;
  const used = new Set();        // media that will be seen or heard
  const skipped = new Set();     // tracks with clips in the range that are left out
  for (const c of clips) {
    const tr = p.tracks.find((t) => t.id === c.trackId);
    if (!tr) continue;
    if (tr.kind === 'video' ? tr.hidden : !audioTrackAudible(tr, p.tracks)) { skipped.add(tr); continue; }
    if (tr.kind === 'audio' && (c.mute || !(c.vol > 0))) continue;
    if (c.mediaId) used.add(c.mediaId);
  }
  const files = p.media.filter((m) => used.has(m.id));
  const status = (m) => rt.get(m.id)?.status;
  return {
    from, to, duration: to - from,
    loading: files.filter((m) => status(m) === 'loading'),
    offline: files.filter((m) => status(m) !== 'ready' && status(m) !== 'loading'),
    previews: files.filter((m) => status(m) === 'ready' && isPreviewCopy(m)),
    hidden: p.tracks.filter((t) => t.kind === 'video' && skipped.has(t)),
    muted: p.tracks.filter((t) => t.kind === 'audio' && skipped.has(t)),
  };
}

// One sentence on what went wrong, and what to do about it when that is known.
function explain(err) {
  const what = String((err && err.message) || err).trim().replace(/[.\s]*$/, '.');
  if (/timeline is empty/i.test(what)) return 'There are no clips in this range, so there is nothing to export. Choose another range or add clips, then export again.';
  if (err instanceof RangeError || /memory|allocation/i.test(what)) return 'The browser ran out of memory. Close other tabs, or choose a smaller frame size or a shorter range, then export again.';
  return /\b(Try|Open|Check)\b/.test(what) ? what : `${what} Try a smaller frame size or a lower quality, then export again.`;
}

let dialog = null;   // the open dialog's { frame, changed } hooks, or null

// The store has no way to stop listening, so listen once and pass events to whichever dialog is open.
on('frame', () => { if (dialog) dialog.frame(); });
on('media', () => { if (dialog) dialog.changed(); });
on('project', () => { if (dialog) dialog.changed(); });

export function openExportDialog() {
  if (dialog) return;
  pause();
  if (survey(null).duration <= 0) { toast('Add a clip to the timeline first.'); return; }
  const p = state.project;
  const seq = p.seq;
  const sizes = sizeChoices(seq);
  let stage = 'settings';   // 'settings' | 'rendering' | 'done' | 'error'
  let abort = null, ticker = 0, url = null, video = null, saved = false;
  // Where the browser can ask for a folder, Export asks first and the video is written there as it renders.
  const toFolder = canPickSaveFile();
  let outExt = 'mp4';   // what this browser will write, found out before the chooser opens
  if (toFolder) loadMB().then((MB) => MB && MB.canEncodeVideo('avc', { width: 1280, height: 720, bitrate: 4e6 })).then((ok) => { if (ok === false) outExt = 'webm'; }).catch(() => {});

  const button = (id, label, title, onclick, primary) => h('button', { type: 'button', id, class: primary ? 'primary-btn' : 'ghost-btn', text: label, title, onclick });

  // ----- left: the picture, and the range under it -----
  const pw = Math.min(960, seq.width & ~1);
  const preview = h('canvas', { class: 'export-preview', id: 'export-preview', width: pw, height: Math.round((pw * seq.height) / seq.width), role: 'img', 'aria-label': 'The frame at the playhead' });
  const picture = h('div', { class: 'export-stage' }, preview);
  const spanFill = h('i', { class: 'export-span-fill' });
  const spanHead = h('i', { class: 'export-span-head' });
  const fromOut = h('output', { id: 'export-from', class: 'export-tc', title: 'Where the export starts' });
  const toOut = h('output', { id: 'export-to', class: 'export-tc', title: 'Where the export ends' });
  const durOut = h('output', { id: 'export-duration', class: 'export-tc export-tc-main', title: 'Length of the exported video' });
  const inOutOption = h('option', { value: 'inout', text: 'In to Out' });
  const rangeSel = h('select', { id: 'export-range', class: 'export-input' }, h('option', { value: 'all', text: 'Entire sequence' }), inOutOption);
  rangeSel.value = markedRange() ? 'inout' : 'all';   // a marked range is what gets exported unless you say otherwise
  const left = h('div', { class: 'export-left' },
    picture,
    h('div', { class: 'export-span', 'aria-hidden': 'true' }, spanFill, spanHead),
    h('div', { class: 'export-ends' }, fromOut, toOut),
    h('div', { class: 'export-range' }, h('label', { for: 'export-range', text: 'Range' }), rangeSel, h('span', { class: 'export-lbl', text: 'Duration' }), durOut));

  // ----- right: settings -----
  const nameInput = h('input', { type: 'text', id: 'export-name', class: 'export-input', value: safeName(p.name), maxLength: 80, autocomplete: 'off', title: 'Name of the video file' });
  nameInput.spellcheck = false;
  nameInput.addEventListener('change', () => { nameInput.value = safeName(nameInput.value); });
  const sizeSel = h('select', { id: 'export-size', class: 'export-input', title: 'Frame size of the video file' }, sizes.map((s) => h('option', { value: s.value, text: s.label })));
  const qualities = QUALITIES.map(([value, label, bpp]) => {
    const input = h('input', { type: 'radio', name: 'export-quality', id: 'export-q-' + value, value, checked: value === 'high' });
    const rate = h('span', { class: 'export-q-num' }), size = h('span', { class: 'export-q-num' });
    return { value, bpp, input, rate, size, row: h('label', { class: 'export-q', for: input.id, title: label + ' quality' }, input, h('span', { text: label }), rate, size) };
  });
  const form = h('div', { class: 'export-form' },
    h('label', { for: 'export-name', text: 'File name' }), h('div', { class: 'export-name' }, nameInput, h('span', { class: 'export-ext', text: '.mp4' })),
    h('span', { class: 'export-lbl', text: 'Format' }), h('div', {}, h('div', { id: 'export-format', text: 'MP4 (H.264 + AAC)' }), h('div', { class: 'export-note', text: 'A browser that cannot write MP4 saves WebM instead.' })),
    toFolder ? h('span', { class: 'export-lbl', text: 'Save to' }) : null,
    toFolder ? h('div', { class: 'export-note', id: 'export-where', text: 'Export asks for a folder first, then writes the video there as it renders. It opens in the folder you used last time.' }) : null,
    h('label', { for: 'export-size', text: 'Frame size' }), sizeSel,
    h('span', { class: 'export-lbl', id: 'export-quality-lbl', text: 'Quality' }),
    h('div', { class: 'export-quality', id: 'export-quality', role: 'radiogroup', 'aria-labelledby': 'export-quality-lbl' }, qualities.map((q) => q.row)));
  const warnings = h('ul', { class: 'export-warnings', id: 'export-warnings', 'aria-label': 'Things to know before exporting' });
  const right = h('div', { class: 'export-right' });

  // ----- bottom: summary or status, and the buttons -----
  const summary = h('div', { class: 'export-summary', id: 'export-summary', 'aria-live': 'polite' });
  const buttons = h('div', { class: 'export-buttons' });
  const startBtn = button('export-start', 'Export', 'Render the video', () => start(), true);
  const cancelBtn = button('export-cancel', 'Cancel', 'Close without exporting', () => modal.close());

  const modal = openModal({
    title: `Export “${p.name}”`,
    body: h('div', { class: 'export' }, h('div', { class: 'export-cols' }, left, right), h('div', { class: 'export-foot' }, summary, buttons)),
    onClose: () => {
      dialog = null;
      release();
      clearInterval(ticker);
      if (abort) abort.abort();
      if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
      if (url) URL.revokeObjectURL(url);
    },
  });
  modal.el.classList.add('export-dialog');
  const release = trapFocus(modal.el);
  // A stray Escape must not throw away a finished render; say what to do instead.
  modal.el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && stage === 'done' && !saved) summary.textContent = 'Not saved yet. Save the video, or press Close to discard it.';
  });

  const chosen = () => ({
    marks: rangeSel.value === 'inout' ? markedRange() : null,
    size: sizes.find((s) => s.value === sizeSel.value),
    quality: qualities.find((q) => q.input.checked),
  });

  function paintPreview() {
    const src = document.querySelector('#monitor-canvas');
    if (src && src.width) preview.getContext('2d').drawImage(src, 0, 0, preview.width, preview.height);
  }

  // Range, estimates and warnings for the current choices.
  function refresh() {
    const marked = !!markedRange();
    inOutOption.disabled = !marked;
    if (!marked) rangeSel.value = 'all';
    rangeSel.title = marked ? 'Which part of the sequence to export' : 'To export part of the sequence, set an In and an Out point first (I and O)';
    const { marks, size, quality } = chosen();
    const info = survey(marks);
    const whole = Math.max(seqDuration(), info.to, EPS);
    spanFill.style.left = (info.from / whole) * 100 + '%';
    spanFill.style.width = (info.duration / whole) * 100 + '%';
    spanHead.style.left = (Math.min(state.playhead, whole) / whole) * 100 + '%';
    fromOut.textContent = tc(info.from);
    toOut.textContent = tc(info.to);
    durOut.textContent = tc(info.duration);
    for (const q of qualities) {
      const bps = videoBps(size.w, size.h, seq.fps, q.bpp);
      q.rate.textContent = rateText(bps);
      q.size.textContent = 'about ' + sizeText(((bps + AUDIO_BPS) * info.duration) / 8);
    }
    summary.textContent = `MP4 · ${size.w}×${size.h} · ${seq.fps} fps · ${tc(info.duration)} · ${quality.rate.textContent} · ${quality.size.textContent}`;
    startBtn.disabled = info.duration <= 0;

    const rows = [];
    const warn = (id, text, action) => rows.push(h('li', { class: 'export-warn', 'data-warn': id }, h('span', { class: 'export-warn-icon', html: WARN }), h('span', { text }), action));
    const link = (id, label, title) => h('button', { type: 'button', class: 'chip-btn', id, text: label, title, onclick: () => run('file.link') });
    if (info.duration <= 0) warn('empty', `There are no clips ${marks ? 'between In and Out' : 'on the timeline'}, so there is nothing to export.`);
    if (info.loading.length) warn('loading', `${info.loading.length} file${info.loading.length > 1 ? 's are' : ' is'} still loading. Wait a moment, or ${info.loading.length > 1 ? 'they' : 'it'} will be black or silent in the video.`);
    if (info.offline.length) {
      const n = info.offline.length;
      warn('offline', `${n} file${n > 1 ? 's are' : ' is'} offline and will be black or silent in the video: ${some(info.offline.map((m) => m.name))}.`,
        link('export-link', 'Link media…', 'Choose the missing files. They link up by name.'));
    }
    if (info.previews.length) {
      const n = info.previews.length;
      warn('previews', `${n > 1 ? `${n} files are still preview copies` : '1 file is still a preview copy'}, so the picture is lower quality: ${some(info.previews.map((m) => m.name))}.`,
        link('export-attach', 'Attach originals…', 'Choose the original files. They attach by name.'));
    }
    if (info.duration > LONG && !toFolder) warn('long', 'This is longer than 20 minutes. The whole file is built in memory, so close other heavy tabs first.');
    if (info.hidden.length || info.muted.length) {
      const parts = [];
      if (info.hidden.length) parts.push(`hidden video track${info.hidden.length > 1 ? 's' : ''} ${info.hidden.map((t) => t.name).join(', ')}`);
      if (info.muted.length) parts.push(`muted audio track${info.muted.length > 1 ? 's' : ''} ${info.muted.map((t) => t.name).join(', ')}`);
      const text = parts.join(' and ') + (info.hidden.length + info.muted.length > 1 ? ' are' : ' is') + ' left out.';
      warn('tracks', text[0].toUpperCase() + text.slice(1));
    }
    // Files arriving rebuild the list; a button that had the keyboard keeps it (or hands it to Export).
    const held = warnings.contains(document.activeElement) ? document.activeElement.id : '';
    warnings.replaceChildren(...rows);
    warnings.hidden = !rows.length;
    if (held) (warnings.querySelector('#' + held) || startBtn).focus();
  }

  function showSettings() {
    stage = 'settings';
    modal.dismissable = true;
    rangeSel.disabled = false;
    right.replaceChildren(form, warnings);
    buttons.replaceChildren(cancelBtn, startBtn);
    refresh();
    startBtn.focus();
  }

  async function start() {
    const { marks, size, quality } = chosen();
    const base = safeName(nameInput.value);
    let file = null;
    if (toFolder) {
      startBtn.disabled = true;
      const picked = await pickSaveFile(`${base}.${outExt}`, outExt === 'mp4' ? 'MP4 video' : 'WebM video', outExt === 'mp4' ? { 'video/mp4': ['.mp4'] } : { 'video/webm': ['.webm'] });
      startBtn.disabled = false;
      if (modal.closed || picked === 'cancelled') return;   // chooser closed: stay on the settings
      file = picked;   // null where the chooser is blocked: the video is built first, then saved
    }
    stage = 'rendering';
    modal.dismissable = false;
    rangeSel.disabled = true;
    abort = new AbortController();

    const phaseEl = h('strong', { id: 'export-phase', text: 'Starting', 'aria-live': 'polite' });
    const pctEl = h('span', { class: 'export-tc', text: '0%' });
    const fill = h('i');
    const bar = h('div', { class: 'export-bar waiting', id: 'export-bar', role: 'progressbar', 'aria-label': 'Export progress', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, fill);
    const framesEl = h('dd', { id: 'export-frames', text: '–' });
    const elapsedEl = h('dd', { id: 'export-elapsed', text: '0:00' });
    const leftEl = h('dd', { id: 'export-left', text: '–' });
    right.replaceChildren(h('div', { class: 'export-progress' },
      h('div', { class: 'export-phase' }, phaseEl, pctEl), bar,
      h('dl', { class: 'export-facts-list' }, h('dt', { text: 'Frames' }), framesEl, h('dt', { text: 'Elapsed' }), elapsedEl, h('dt', { text: 'Time left' }), leftEl),
      h('p', { class: 'export-note', text: 'Keep this tab in front while it renders.' })));
    const stopBtn = button('export-stop', 'Cancel', 'Stop rendering', () => {
      stopBtn.disabled = true;
      stopBtn.textContent = 'Cancelling…';
      abort.abort();
    });
    buttons.replaceChildren(stopBtn);
    stopBtn.focus();

    const t0 = performance.now();
    let renderFrom = 0;   // when the first frame was rendered; the time before that is sound mixing
    ticker = setInterval(() => { elapsedEl.textContent = clock((performance.now() - t0) / 1000); }, 250);
    const onProgress = ({ phase, done, total }) => {
      const now = performance.now();
      if (phase === 'Rendering' && !renderFrom) renderFrom = now;
      const pct = total ? Math.floor((done / total) * 100) : 0;
      phaseEl.textContent = phase;
      pctEl.textContent = pct + '%';
      fill.style.width = pct + '%';
      bar.setAttribute('aria-valuenow', String(pct));
      bar.classList.toggle('waiting', phase !== 'Rendering' && done === 0);
      framesEl.textContent = `${done} of ${total}`;
      // An estimate needs a little history: wait for a second of rendering.
      leftEl.textContent = phase === 'Rendering' && done > 0 && now - renderFrom > 1000 ? 'about ' + clock((((now - renderFrom) / done) * (total - done)) / 1000) : '–';
    };

    try {
      const res = await renderSequence({
        quality: quality.value, signal: abort.signal, onProgress,
        range: marks ? { from: marks[0], to: marks[1] } : undefined,
        size: size.value === 'match' ? undefined : { width: size.w, height: size.h },
        file,
      });
      if (!modal.closed) await showDone(res, res.file ? res.file.name : `${base}.${res.ext}`, (performance.now() - t0) / 1000);
    } catch (e) {
      if (modal.closed) return;
      if (e instanceof ExportCancelled) { showSettings(); toast('Export cancelled'); } else { console.warn('Export failed', e); showError(e); }
    } finally {
      clearInterval(ticker);
      abort = null;
    }
  }

  async function showDone(res, filename, secs) {
    stage = 'done';
    const onDisk = !!res.file;   // already written into the folder the person chose
    let made = res.blob;
    if (onDisk) { try { made = await res.file.getFile(); } catch { made = null; } }
    if (modal.closed) return;
    if (made) {
      url = URL.createObjectURL(made);
      video = h('video', { class: 'export-result', id: 'export-video', controls: true, playsInline: true, src: url, 'aria-label': 'The exported video' });
      picture.replaceChildren(video);
    }
    const sound = res.audioCodec ? CODECS[res.audioCodec] || res.audioCodec : 'no sound';
    const facts = [
      ['Name', filename],
      ['Format', `${res.ext.toUpperCase()} (${CODECS[res.videoCodec] || res.videoCodec} + ${sound})`],
      ['Size', sizeText(res.size)],
      ['Frame size', `${res.width}×${res.height} · ${res.fps} fps`],
      ['Length', tc(res.duration, res.fps)],
      ['Time taken', secs < 60 ? `${secs < 10 ? secs.toFixed(1) : Math.round(secs)} s` : `${Math.floor(secs / 60)} min ${Math.round(secs % 60)} s`],
    ];
    const notes = res.warnings.slice();
    if (res.ext !== 'mp4') notes.push('This browser could not write MP4, so the file is WebM. Chrome and Edge on a computer write MP4.');
    if (onDisk && !filename.toLowerCase().endsWith('.' + res.ext)) notes.push(`The file holds ${res.ext.toUpperCase()} video. Rename it to end in .${res.ext} so other apps open it.`);
    right.replaceChildren(
      h('div', { class: 'export-done' }, h('span', { class: 'export-done-icon', html: DONE }), h('strong', { text: 'Export finished' })),
      h('dl', { class: 'export-facts-list', id: 'export-file' }, facts.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])),
      notes.length ? h('ul', { class: 'export-warnings', id: 'export-notes' }, notes.map((text) => h('li', { class: 'export-warn' }, h('span', { class: 'export-warn-icon', html: WARN }), h('span', { text })))) : null);
    if (onDisk) {
      saved = true;
      modal.dismissable = true;
      summary.textContent = `Saved as “${filename}” in the folder you chose.`;
      const close = button('export-close', 'Close', 'Close the export dialog', () => modal.close(), true);
      buttons.replaceChildren(close);
      close.focus();
      return;
    }
    summary.textContent = 'The video is ready. Save it to keep it.';
    const saveBtn = button('export-save', 'Save video', `Save ${filename}`, async () => {
      saveBtn.disabled = true;
      summary.textContent = 'Saving…';
      const result = await saveFile(filename, res.blob);
      saveBtn.disabled = false;
      saved = saved || result === 'saved';
      modal.dismissable = saved;
      summary.textContent = SAVE_TEXT[result];
    }, true);
    buttons.replaceChildren(button('export-close', 'Close', 'Close the export dialog', () => modal.close()), saveBtn);
    saveBtn.focus();
  }

  function showError(err) {
    stage = 'error';
    modal.dismissable = true;
    right.replaceChildren(h('div', { class: 'export-error', id: 'export-error', role: 'alert' },
      h('div', { class: 'export-done' }, h('span', { class: 'export-done-icon export-failed-icon', html: FAILED }), h('strong', { text: 'The export stopped' })),
      h('p', { text: explain(err) })));
    summary.textContent = '';
    const close = button('export-close', 'Close', 'Close the export dialog', () => modal.close(), true);
    buttons.replaceChildren(close);
    close.focus();
  }

  for (const el of [rangeSel, sizeSel, ...qualities.map((q) => q.input)]) el.addEventListener('change', refresh);
  dialog = {
    frame: () => { if (stage !== 'done') paintPreview(); },
    changed: () => { if (stage === 'settings') refresh(); },
  };
  paintPreview();
  showSettings();
}
