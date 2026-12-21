// Commands. Buttons, menus and keyboard shortcuts all call these.

import {
  state, emit, commit, EPS, q, fps, clipById, trackById, mediaById, clipEnd, seqDuration,
  undo, redo, setProject, newProject, normalizeProject, projectJson,
} from './store.js';
import * as ed from './edits.js';
import * as tr from './trims.js';
import { addTextClip } from './text.js';
import { pause, seek, playRange } from './player.js';
import { setSelection } from './timeline.js';
import { toast, confirmDialog, openModal, saveFile, safeName, h } from './ui.js';
import { rt, importFiles, restoreMedia, mediaReady, relinkTo, dropAllRuntime } from './media.js';

let clipboard = [];
const unlocked = (id) => { const c = clipById(id); return c && !trackById(c.trackId).locked; };
const partWay = () => toast('Other tracks have clips that start or end inside this gap, so it closed only as far as they allow.');

export const A = {
  setTool(tool) { state.tool = tool; emit('tool'); },
  toggleSnap() { state.snap = !state.snap; emit('tool'); },
  toggleLinked() { state.linked = !state.linked; emit('tool'); },

  // ----- editing -----
  splitAtPlayhead() {
    const t = q(state.playhead);
    let targets = ed.clipsAt(t).filter((c) => !trackById(c.trackId).locked);
    const picked = targets.filter((c) => state.sel.has(c.id));
    if (picked.length) targets = picked;
    if (!targets.length || !ed.splitAt(targets.map((c) => c.id), t).length) { toast('Put the playhead inside a clip to cut it.'); return; }
    commit();
  },
  deleteSel(ripple) {
    if (state.gapSel) {
      const r = ed.closeGap(state.gapSel);
      state.gapSel = null;
      commit(); emit('selection');
      if (r.closed < r.wanted - EPS) partWay();
      return;
    }
    const ids = [...state.sel].filter(unlocked);
    if (!ids.length) return;
    if (ripple) {
      const r = ed.rippleDelete(ids);
      if (r.closed < r.wanted - EPS) partWay();
    } else ed.removeClips(ids);
    state.sel.clear();
    commit(); emit('selection');
  },
  rippleTrim(side) {
    pause();
    const to = ed.rippleTrim(side, q(state.playhead), state.sel);
    if (to == null) { toast('Put the playhead inside a clip first.'); return; }
    commit();
    seek(to);
  },
  selectAll() { setSelection(state.project.clips.filter((c) => unlocked(c.id)).map((c) => c.id)); },
  deselect() { setSelection([]); },
  copy() {
    const clips = [...state.sel].map(clipById).filter(Boolean);
    if (clips.length) clipboard = JSON.parse(JSON.stringify(clips)); // a snapshot: later edits to the clips do not change it
    return clips.length;
  },
  cut() { if (A.copy()) A.deleteSel(false); },
  canPaste: () => clipboard.length > 0,
  paste(t = q(state.playhead)) {
    if (!clipboard.length) return;
    const ids = ed.paste(clipboard, t);
    if (!ids.length) return;
    state.sel = new Set(ids); state.gapSel = null;
    commit(); emit('selection');
  },
  toggleLink() {
    const ids = [...state.sel].filter(unlocked);
    if (!ids.length) return;
    const linked = ids.some((id) => clipById(id).linkId);
    if (!linked && ids.length < 2) { toast('Select two or more clips to link them.'); return; }
    ed.setLinked(ids, !linked);
    commit(); emit('selection');
  },
  toggleMuteSel() {
    const clips = [...state.sel].map(clipById).filter((c) => c && trackById(c.trackId).kind === 'audio');
    if (!clips.length) return;
    const mute = !clips.every((c) => c.mute);
    for (const c of clips) c.mute = mute;
    commit();
  },
  replaceWithBin() {
    const m = mediaById(state.binSel);
    if (!m) { toast('Pick a file in the Project panel first.'); return; }
    if (!ed.replaceMedia([...state.sel], m)) { toast('That file cannot replace the selected clips.'); return; }
    commit();
  },
  addTrackPair() {
    const tracks = state.project.tracks;
    const n = (kind) => tracks.filter((t) => t.kind === kind).length + 1;
    const mk = (kind, name) => ({ id: name, kind, name, hidden: false, muted: false, solo: false, locked: false });
    let v = n('video'), a = n('audio');
    while (tracks.some((t) => t.id === 'V' + v)) v++;
    while (tracks.some((t) => t.id === 'A' + a)) a++;
    tracks.unshift(mk('video', 'V' + v));
    tracks.push(mk('audio', 'A' + a));
    commit();
  },

  // ----- transport -----
  step(frames) { pause(); seek(Math.max(0, q(state.playhead) + frames / fps())); },
  gotoStart() { seek(0); },
  gotoEnd() { pause(); seek(seqDuration()); },
  gotoEdit(dir) {
    const pts = ed.editPoints();
    const t = q(state.playhead);
    const next = dir > 0 ? pts.find((x) => x > t + EPS) : [...pts].reverse().find((x) => x < t - EPS);
    if (next != null) { pause(); seek(next); }
  },

  undo() { if (!undo()) toast('Nothing to undo'); },
  redo() { if (!redo()) toast('Nothing to redo'); },

  // ----- media -----
  async importMedia(files, dropPoint) {
    const list = [...files];
    if (!list.length) return;
    const res = await importFiles(list);
    if (res.added.length) {
      if (dropPoint) {
        let t = dropPoint.time;
        const ids = [];
        for (const m of res.added) {
          ids.push(...ed.insertMedia(m, dropPoint.trackId, t));
          t += ed.placedLength(m);
        }
        state.sel = new Set(ids); state.gapSel = null;
      }
      commit(); emit('selection');
    } else if (res.relinked) emit('project');
    const parts = [];
    if (res.added.length) parts.push(`${res.added.length} file${res.added.length > 1 ? 's' : ''} imported`);
    if (res.relinked) parts.push(`${res.relinked} relinked`);
    if (res.skipped.length) parts.push(`could not open ${res.skipped.slice(0, 3).join(', ')}${res.skipped.length > 3 ? '…' : ''}`);
    // Gigabyte files are linked, not copied into the browser: say so once, so a reload is no surprise.
    if (res.big && (res.added.length || res.relinked)) parts.push('large files stay linked until you reload this page');
    if (parts.length) toast(parts.join(' · '), { error: res.skipped.length > 0 && !res.added.length && !res.relinked });
  },
  async locateMedia(m, file) {
    const ok = await relinkTo(m, file);
    if (ok) { commit(); toast(`Linked “${file.name}”.`); }
    else toast('That file cannot stand in for this one. Pick a file of the same kind.', { error: true });
  },
  addAtPlayhead(m) {
    if (!mediaReady(m.id)) {
      const r = rt.get(m.id);
      toast(r && r.status === 'loading' ? 'Still loading this file.' : r && r.status === 'error' ? (r.note || 'This file cannot be played here.') : 'This file is offline. Import it again to relink.');
      return;
    }
    let t = q(state.playhead);
    let track = ed.freeTrackFor(m, t);
    if (!track) {
      const { v, a } = ed.targetTracks(m, m.kind === 'audio' ? state.project.tracks.find((x) => x.kind === 'audio').id : state.project.tracks.filter((x) => x.kind === 'video').pop().id);
      track = v || a;
      t = Math.max(...[v, a].filter(Boolean).flatMap((tr) => ed.onTrack(tr.id).map(clipEnd)), 0);
    }
    const ids = ed.insertMedia(m, track.id, t);
    if (!ids.length) { toast('That track is locked.'); return; }
    state.sel = new Set(ids); state.gapSel = null;
    commit(); emit('selection');
  },
  async removeMediaItem(m) {
    const used = state.project.clips.filter((c) => c.mediaId === m.id);
    if (used.length) {
      const ok = await confirmDialog('Remove this file?', `“${m.name}” is used by ${used.length} clip${used.length > 1 ? 's' : ''} on the timeline. They will be removed too. You can undo this.`, 'Remove');
      if (!ok) return;
      ed.removeClips(used.map((c) => c.id));
    }
    state.project.media = state.project.media.filter((x) => x.id !== m.id);
    if (state.binSel === m.id) state.binSel = null;
    for (const id of [...state.sel]) if (!clipById(id)) state.sel.delete(id);
    commit(); emit('selection');
  },

  // ----- sequence -----
  setSequence(patch) {
    const seq = state.project.seq;
    const oldFps = seq.fps;
    Object.assign(seq, patch);
    if (seq.fps !== oldFps) ed.setFrameRate(seq.fps);
    commit();
    seek(state.playhead);
  },

  // ----- project files -----
  async newProject() {
    if (state.project.clips.length || state.project.media.length) {
      const ok = await confirmDialog('Start a new project?', 'The current timeline is cleared. Save it first if you want to keep it.', 'New project');
      if (!ok) return;
    }
    pause();
    Object.assign(state.source, { mediaId: null, in: null, out: null, time: 0 });   // the Source monitor closes its file
    dropAllRuntime();
    setProject(newProject());
    restoreMedia();
  },
  async openProjectFile(file) {
    let raw;
    try { raw = JSON.parse(await file.text()); } catch { toast('That file is not a Cutroom project.', { error: true }); return; }
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.clips)) { toast('That file is not a Cutroom project.', { error: true }); return; }
    A.loadProject(raw);
  },
  loadProject(raw) {
    let project;
    try { project = normalizeProject(raw); } catch { toast('That project file could not be read.', { error: true }); return; }
    pause();
    Object.assign(state.source, { mediaId: null, in: null, out: null, time: 0 });   // the Source monitor closes its file
    dropAllRuntime();
    setProject(project);
    restoreMedia();
  },
  async saveProject() {
    const name = safeName(state.project.name) + '.cutroom.json';
    const json = projectJson();
    const res = await saveFile(name, json);
    if (res === 'saved') toast('Project file saved. Media files are not inside it; keep them alongside.');
    else if (res === 'busy') toast('A save is already open. Try again in a moment.');
    else if (res === 'unavailable') {
      const ta = h('textarea', { id: 'project-json', readOnly: true, value: json, 'aria-label': 'Project file contents' });
      const m = openModal({
        title: 'Copy the project',
        body: [
          'Saving files is not available in this view. Copy the project text and keep it in a file ending in .cutroom.json; Open reads it back.',
          ta,
        ],
        actions: [
          { label: 'Close', onClick: (mm) => mm.close() },
          {
            label: 'Copy', primary: true, onClick: async () => {
              try { await navigator.clipboard.writeText(json); toast('Copied'); }
              catch { ta.focus(); ta.select(); toast('Press Ctrl/Cmd+C to copy the selected text.'); }
            },
          },
        ],
      });
      m.el.classList.add('wide');
    }
  },

  // ----- more editing -----
  addEditAll() {
    const t = q(state.playhead);
    if (!ed.splitAt(ed.clipsAt(t).filter((c) => !trackById(c.trackId).locked).map((c) => c.id), t).length) { toast('No clip under the playhead to cut.'); return; }
    commit();
  },
  toggleEnable() {
    const clips = [...state.sel].map(clipById).filter(Boolean);
    if (!clips.length) return;
    const on = !clips.every((c) => c.enabled !== false);
    for (const c of clips) c.enabled = on;
    commit();
  },
  nudge(frames) { if (tr.nudge([...state.sel], frames)) commit(); },
  nudgeTrack(dir) { if (tr.nudgeTrack([...state.sel], dir)) commit(); },
  selectAtPlayhead() {
    const t = q(state.playhead);
    const hit = state.project.clips.filter((c) => unlocked(c.id) && c.start <= t + EPS && clipEnd(c) > t + EPS && [state.targets.v, state.targets.a].includes(c.trackId));
    const pick = hit.length ? hit : state.project.clips.filter((c) => unlocked(c.id) && c.start <= t + EPS && clipEnd(c) > t + EPS).slice(-1);
    setSelection(state.linked ? ed.withPartners(pick.map((c) => c.id)) : pick.map((c) => c.id));
  },
  newText() {
    const { width, height } = state.project.seq;
    const clip = addTextClip(width / 2, height / 2);
    if (!clip) { toast('No free video track at the playhead. Add a track first.'); return null; }
    state.sel = new Set([clip.id]); state.gapSel = null;
    commit(); emit('selection');
    return clip;
  },

  // ----- In and Out, lift and extract -----
  mark(which) { tr.setMark(which, q(state.playhead)); commit(); },
  clearMark(which) { if (which) tr.setMark(which, null); else tr.clearMarks(); commit(); },
  markClip() {
    const t = q(state.playhead);
    let clips = [...state.sel].map(clipById).filter(Boolean);
    if (!clips.length) clips = state.project.clips.filter((c) => c.start <= t + EPS && clipEnd(c) > t + EPS && [state.targets.v, state.targets.a].includes(c.trackId));
    if (!clips.length) clips = state.project.clips.filter((c) => c.start <= t + EPS && clipEnd(c) > t + EPS);
    if (!clips.length) return;
    tr.setMark('in', Math.min(...clips.map((c) => c.start)));
    tr.setMark('out', Math.max(...clips.map(clipEnd)));
    commit();
  },
  gotoMark(which) {
    const m = state.project.marks || {};
    pause();
    seek(m[which] != null ? m[which] : which === 'in' ? 0 : seqDuration());
  },
  liftOrExtract(extract) {
    const range = tr.markedRange();
    if (!range) { toast('Set an In and an Out point first (I and O).'); return; }
    if (extract) tr.extractRange(range[0], range[1]); else tr.liftRange(range[0], range[1]);
    tr.clearMarks();
    state.sel.clear(); state.gapSel = null;
    commit(); emit('selection');
    if (extract) seek(range[0]);
  },
  playInToOut() {
    const range = tr.markedRange() || [0, seqDuration()];
    playRange(range[0], range[1]);
  },

  // ----- markers -----
  addMarker() { tr.addMarker(q(state.playhead)); commit(); },
  gotoMarker(dir) {
    const t = q(state.playhead);
    const ms = [...(state.project.markers || [])].sort((a, b) => a.t - b.t);
    const next = dir > 0 ? ms.find((m) => m.t > t + EPS) : ms.reverse().find((m) => m.t < t - EPS);
    if (next) { pause(); seek(next.t); }
  },
  clearMarker(all) {
    const t = q(state.playhead);
    const before = (state.project.markers || []).length;
    state.project.markers = all ? [] : (state.project.markers || []).filter((m) => Math.abs(m.t - t) > EPS);
    if (state.project.markers.length !== before) commit();
  },

  // ----- Source monitor -> timeline -----
  // Puts the Source monitor's In-to-Out (or the whole file) at the playhead on the target tracks.
  sourceEdit(insert) {
    const src = state.source;
    const m = mediaById(src.mediaId);
    if (!m) { toast('Open a file in the Source monitor first (double-click it in the Project panel).'); return; }
    if (!mediaReady(m.id)) { toast('This file is offline.'); return; }
    const len = m.kind === 'image' ? 5 : ed.mediaLength(m);
    const inT = m.kind === 'image' ? 0 : q(Math.max(0, src.in ?? 0));
    const outT = m.kind === 'image' ? 5 : q(Math.min(len, src.out ?? len));
    const dur = q(outT - inT);
    if (!(dur > 0)) return;
    const t = q(state.playhead);
    const trackId = m.kind === 'audio' ? state.targets.a : state.targets.v;
    if (!trackById(trackId) || trackById(trackId).locked) { toast('The target track is locked or missing.'); return; }
    pause();
    if (insert) tr.rippleOpen(t, dur);
    const ids = ed.insertMedia(m, trackId, t, { in: inT, dur });
    if (!ids.length) return;
    state.sel = new Set(ids); state.gapSel = null;
    commit(); emit('selection');
    seek(t + dur);
  },
  openInSource(mediaId, inT = null, outT = null) {
    state.source = { mediaId, in: inT, out: outT, time: inT ?? 0 };
    emit('source');
  },
  setProxies(on) { state.proxies = on; emit('media'); emit('tool'); },
  // Saves the file behind a Project item to the computer: the original where it is attached, else the copy
  // that came with the page (named so that it links back by itself when added to another copy of the editor).
  async saveMediaCopy(m) {
    const r = rt.get(m.id);
    const blob = r && (r.full ? r.full.blob : r.blob);
    if (!blob) { toast('That file is offline, so there is nothing to save.', { error: true }); return; }
    const own = m.src && !r.full ? String(m.src).split('/').pop() : null;
    const res = await saveFile(safeName(own || m.name), blob);
    if (res === 'saved') toast(`Saved “${own || m.name}”. Check your downloads.`);
    else if (res === 'busy') toast('A save is already open. Try again in a moment.');
    else if (res !== 'declined') toast('Saving files is not available in this view.', { error: true });
  },
  focusPanel(name) { state.focus = name; emit('focus'); },
  // 'editing': monitors side by side over the timeline. 'vertical': a tall Program monitor down the right
  // side, for portrait video. Remembered in this browser.
  setWorkspace(name) {
    state.workspace = name === 'vertical' ? 'vertical' : 'editing';
    try { localStorage.setItem('cutroom.workspace', state.workspace); } catch { /* storage off */ }
    emit('workspace');
  },
};
