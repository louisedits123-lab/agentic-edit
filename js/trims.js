// Trim-tool edits, markers and In/Out marks. Like edits.js, each function changes state.project in
// place and the caller commits. Every edit clamps itself to its own limits, so whatever the caller
// passes, clips never overlap, never get shorter than one frame and never read past their media.

import { state, EPS, uid, q, fps, clipEnd, trackById, mediaById } from './store.js';
import * as ed from './edits.js';

const P = () => state.project;
const frame = () => 1 / fps();
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isLocked = (c) => trackById(c.trackId).locked;
// One pass over the clips, however many ids are asked for (clipById scans the whole list each time).
const pick = (ids) => { const set = ids instanceof Set ? ids : new Set(ids); return P().clips.filter((c) => set.has(c.id)); };
const unlockedOf = (ids) => pick(ids).filter((c) => !isLocked(c));
const asIds = (v) => (typeof v === 'string' ? [v] : v);

// Stills and text have no length of their own: they can be stretched either way without limit.
const isStill = (c) => { const m = mediaById(c.mediaId); return !m || m.kind === 'image'; };
const headRoom = (c) => (isStill(c) ? Infinity : c.in);
const tailRoom = (c) => (isStill(c) ? Infinity : Math.max(0, ed.mediaLength(mediaById(c.mediaId)) - c.in - c.dur));

function apply(changes) {
  for (const ch of changes) { ch.clip.start = q(ch.start); ch.clip.in = Math.max(0, q(ch.in)); ch.clip.dur = q(ch.dur); }
}

// Puts every clip's times exactly on the frame grid. A sum such as start + dur can land one float step
// away from the frame it means, and ed.overwrite compares a clip's start with the range start without
// a tolerance: a clip that starts on the range's first frame but one step "before" it would be cut to
// nothing instead of trimmed. Settling first, and passing frame-exact bounds, keeps that comparison honest.
export function settleTimes() {
  for (const c of P().clips) { c.start = q(c.start); c.dur = q(c.dur); }
}
const clearRange = (trackId, start, end, exclude) => ed.overwrite(trackId, q(start), q(end), exclude);

// Puts clips (or copies of them) at new places and clears what they land on. src: id -> clip.
function place(moves, src, copy) {
  const links = new Map();
  const placed = moves.map((m) => {
    const from = src.get(m.id);
    const c = copy ? { ...from, id: uid() } : from;
    if (copy && c.linkId) { if (!links.has(c.linkId)) links.set(c.linkId, uid()); c.linkId = links.get(c.linkId); }
    c.start = q(m.start); c.trackId = m.trackId;
    return c;
  });
  const own = new Set(placed.map((c) => c.id));
  for (const c of placed) clearRange(c.trackId, c.start, clipEnd(c), own);
  return placed;
}

// ---------- ripple ----------
// The mirror of ed.rippleRange: opens `amount` seconds of empty time at `t` on every unlocked track.
// Clips that start at or after t move right. A clip that runs across t (a music bed, a logo, a title)
// gets longer to keep covering the new time when its media has room; otherwise it stays as it is.
export function rippleOpen(t, amount) {
  t = q(t); amount = q(amount);
  if (!(amount > EPS)) return 0;
  const locked = new Set(P().tracks.filter((tr) => tr.locked).map((tr) => tr.id));
  for (const c of P().clips) {
    if (locked.has(c.trackId)) continue;
    if (c.start >= t - EPS) c.start = q(c.start + amount);
    else if (clipEnd(c) > t + EPS && tailRoom(c) >= amount - EPS) c.dur = q(c.dur + amount);
  }
  return amount;
}

// The clips of `ids` that share the edge being trimmed (the first clip's edge decides the edit point).
function rippleSet(ids, side) {
  const clips = unlockedOf(ids);
  if (!clips.length) return { clips, edge: 0 };
  const at = (c) => (side === 'l' ? c.start : clipEnd(c));
  const edge = at(clips[0]);
  return { clips: clips.filter((c) => Math.abs(at(c) - edge) < EPS), edge };
}

// How far the edge may move in a ripple trim: [min, max] seconds, positive = to the right.
// Neighbours never limit a ripple trim (they move out of the way); only clip and media length do.
export function trimLimitsRipple(ids, side) {
  const { clips } = rippleSet(ids, side);
  if (!clips.length) return [0, 0];
  let lo = -Infinity, hi = Infinity;
  for (const c of clips) {
    if (side === 'l') { lo = Math.max(lo, -headRoom(c)); hi = Math.min(hi, c.dur - frame()); }
    else { lo = Math.max(lo, -(c.dur - frame())); hi = Math.min(hi, tailRoom(c)); }
  }
  return [lo, hi];
}

// Ripple trim: moves the in (side 'l') or out (side 'r') edge of the clips by delta and closes or
// opens the same amount of time on every unlocked track, so nothing after the edit goes out of sync.
// Returns the delta that was applied.
export function rippleTrimEdge(ids, side, delta) {
  const { clips, edge } = rippleSet(ids, side);
  if (!clips.length) return 0;
  const [lo, hi] = trimLimitsRipple(ids, side);
  delta = q(clamp(delta, lo, hi));
  if (Math.abs(delta) < EPS) return 0;
  if (side === 'r') {
    if (delta < 0) ed.rippleRange(edge + delta, edge);            // shorter: that time leaves the sequence
    else { rippleOpen(edge, delta); for (const c of clips) c.dur = q(c.dur + delta); }
  } else if (delta > 0) ed.rippleRange(edge, edge + delta);       // head trimmed away, the rest closes up
  else {
    // Longer at the head: the clip keeps its place, shows earlier frames, and everything after moves right.
    rippleOpen(edge, -delta);
    for (const c of clips) { c.start = q(edge); c.in = Math.max(0, q(c.in + delta)); c.dur = q(c.dur - delta); }
  }
  return delta;
}

// ---------- roll ----------
// A rolling edit moves a cut: the left clips' out point and the right clips' in point together.
export function rollLimits(leftIds, rightIds) {
  const L = new Set(leftIds), R = new Set(rightIds);
  let lo = -Infinity, hi = Infinity;
  const narrow = ([a, b]) => { lo = Math.max(lo, a); hi = Math.min(hi, b); };
  for (const c of unlockedOf(L)) narrow(ed.trimRange(c, 'r', R));
  for (const c of unlockedOf(R)) narrow(ed.trimRange(c, 'l', L));
  return lo > hi || lo === -Infinity ? [0, 0] : [lo, hi];
}
export function rollChanges(leftIds, rightIds, delta) {
  const out = [];
  for (const c of unlockedOf(leftIds)) out.push({ clip: c, start: c.start, in: c.in, dur: c.dur + delta });
  for (const c of unlockedOf(rightIds)) out.push({ clip: c, start: c.start + delta, in: c.in + delta, dur: c.dur - delta });
  return out;
}
export function rollEdit(leftIds, rightIds, delta) {
  const [lo, hi] = rollLimits(leftIds, rightIds);
  delta = q(clamp(delta, lo, hi));
  if (Math.abs(delta) > EPS) apply(rollChanges(leftIds, rightIds, delta));
  return delta;
}

// ---------- slip ----------
// Slipping changes which part of the source a clip shows; its place and length stay. delta is in
// source seconds: positive shows later material.
export function slipLimits(ids) {
  let lo = -Infinity, hi = Infinity;
  for (const c of unlockedOf(ids)) {
    if (isStill(c)) continue;
    lo = Math.max(lo, -c.in); hi = Math.min(hi, tailRoom(c));
  }
  return lo === -Infinity ? [0, 0] : [lo, hi];
}
export function slipChanges(ids, delta) {
  return unlockedOf(ids).filter((c) => !isStill(c)).map((c) => ({ clip: c, start: c.start, in: c.in + delta, dur: c.dur }));
}
export function slip(ids, delta) {
  const [lo, hi] = slipLimits(ids);
  delta = q(clamp(delta, lo, hi));
  if (Math.abs(delta) > EPS) apply(slipChanges(ids, delta));
  return delta;
}

// ---------- slide ----------
// Sliding moves a clip along its track while its neighbours make room: the clip before gets longer
// or shorter at its tail, the clip after at its head. Next to a gap, the gap changes size instead.
function slidePlan(ids) {
  const set = new Set(asIds(ids));
  const plan = [];
  for (const c of unlockedOf(set)) {
    const others = ed.onTrack(c.trackId).filter((o) => o.id !== c.id);
    let prev = null, next = null, prevEnd = 0, nextStart = Infinity;
    for (const o of others) {
      if (clipEnd(o) <= c.start + EPS && clipEnd(o) > prevEnd - EPS) { prevEnd = clipEnd(o); prev = o; }
      if (o.start >= clipEnd(c) - EPS && o.start < nextStart) { nextStart = o.start; next = o; }
    }
    plan.push({
      clip: c, prevEnd, nextStart,
      // A neighbour that slides along is no neighbour: the two move as one block.
      prev: prev && Math.abs(prevEnd - c.start) < EPS ? (set.has(prev.id) ? 'moving' : prev) : null,
      next: next && Math.abs(nextStart - clipEnd(c)) < EPS ? (set.has(next.id) ? 'moving' : next) : null,
    });
  }
  return plan;
}
export function slideLimits(ids) {
  const plan = slidePlan(ids);
  if (!plan.length) return [0, 0];
  let lo = -Infinity, hi = Infinity;
  for (const { clip, prev, next, prevEnd, nextStart } of plan) {
    if (prev === null) lo = Math.max(lo, -(clip.start - prevEnd));
    else if (prev !== 'moving') { lo = Math.max(lo, -(prev.dur - frame())); hi = Math.min(hi, tailRoom(prev)); }
    if (next === null) hi = Math.min(hi, nextStart - clipEnd(clip));
    else if (next !== 'moving') { hi = Math.min(hi, next.dur - frame()); lo = Math.max(lo, -headRoom(next)); }
  }
  return lo > hi ? [0, 0] : [lo, hi];
}
export function slideChanges(ids, delta) {
  const byClip = new Map();
  const of = (c) => { if (!byClip.has(c)) byClip.set(c, { clip: c, start: c.start, in: c.in, dur: c.dur }); return byClip.get(c); };
  for (const { clip, prev, next } of slidePlan(ids)) {
    of(clip).start += delta;
    if (prev && prev !== 'moving') of(prev).dur += delta;
    if (next && next !== 'moving') { const n = of(next); n.start += delta; n.in += delta; n.dur -= delta; }
  }
  return [...byClip.values()];
}
export function slide(ids, delta) {
  const [lo, hi] = slideLimits(ids);
  delta = q(clamp(delta, lo, hi));
  if (Math.abs(delta) > EPS) apply(slideChanges(ids, delta));
  return delta;
}

// ---------- selecting and moving ----------
// Ids of every clip that is under or after time t (on one track, or on all unlocked tracks).
export function selectForward(t, trackId) {
  const locked = new Set(P().tracks.filter((tr) => tr.locked).map((tr) => tr.id));
  return P().clips
    .filter((c) => clipEnd(c) > t + EPS && (!trackId || c.trackId === trackId) && !locked.has(c.trackId))
    .map((c) => c.id);
}

// Moves clips (or, with copy, places copies), overwriting what they land on. The same contract as
// ed.applyMove, frame-exact (see settleTimes), and it leaves locked tracks alone.
// moves: [{ id, start, trackId }]. Returns the placed ids.
export function moveClips(moves, copy) {
  settleTimes();
  const src = new Map(pick(moves.map((m) => m.id)).map((c) => [c.id, c]));
  const placed = place(moves.filter((m) => src.has(m.id) && !isLocked(src.get(m.id)) && !trackById(m.trackId).locked), src, copy);
  if (copy) P().clips.push(...placed);
  ed.normalizeLinks();
  return placed.map((c) => c.id);
}

// Moves clips by whole frames, overwriting what they land on. Stops at the start of the sequence.
// Returns the seconds actually moved (0 when nothing moved).
export function nudge(ids, frames) {
  const clips = unlockedOf(ids);
  if (!clips.length) return 0;
  const first = Math.min(...clips.map((c) => c.start));
  const delta = Math.max(q(Math.round(frames) / fps()), -first);
  if (Math.abs(delta) < EPS) return 0;
  moveClips(clips.map((c) => ({ id: c.id, start: q(c.start + delta), trackId: c.trackId })), false);
  return delta;
}

// Moves clips one track up (dir -1) or down (dir +1) among the tracks of their own kind, overwriting
// what they land on. Picture and sound are decided separately, so a linked pair on V1 and A1 can still
// go up to V2 while its sound stays put. Returns true if anything moved.
export function nudgeTrack(ids, dir) {
  const tracks = P().tracks;
  const moves = [];
  for (const kind of ['video', 'audio']) {
    const part = [];
    for (const c of unlockedOf(ids)) {
      const i = tracks.findIndex((t) => t.id === c.trackId);
      if (tracks[i].kind !== kind) continue;
      const target = tracks[i + dir];
      if (!target || target.kind !== kind || target.locked) { part.length = 0; break; }
      part.push({ id: c.id, start: c.start, trackId: target.id });
    }
    moves.push(...part);
  }
  if (!moves.length) return false;
  moveClips(moves, false);
  return true;
}

// An insert move: instead of overwriting what the clips land on, time is opened at the drop point and
// everything from there on moves right. A clip on a receiving track that runs across the drop point
// is cut there, so its second half moves too. moves: [{ id, start, trackId }]. Returns the placed ids.
export function insertMove(moves, copy) {
  settleTimes();
  const found = new Map(pick(moves.map((m) => m.id)).map((c) => [c.id, c]));
  moves = moves.filter((m) => found.has(m.id) && !isLocked(found.get(m.id)) && !trackById(m.trackId).locked);
  if (!moves.length) return [];
  const src = new Map(moves.map((m) => [m.id, found.get(m.id)]));
  const at = q(Math.min(...moves.map((m) => m.start)));
  const span = q(Math.max(...moves.map((m) => m.start + src.get(m.id).dur)) - at);
  // Lift the moving clips out first, so opening time neither shifts nor stretches them.
  if (!copy) P().clips = P().clips.filter((c) => !src.has(c.id));
  const receiving = new Set(moves.map((m) => m.trackId));
  ed.splitAt(P().clips.filter((c) => receiving.has(c.trackId) && c.start < at - EPS && clipEnd(c) > at + EPS).map((c) => c.id), at);
  rippleOpen(at, span);
  const placed = place(moves, src, copy);
  P().clips.push(...placed);
  ed.normalizeLinks();
  return placed.map((c) => c.id);
}

// ---------- ranges ----------
// Lift: removes what is in [a, b) on every unlocked track and leaves the gap.
export function liftRange(a, b) {
  a = q(Math.max(0, a)); b = q(b);
  if (!(b - a > EPS)) return 0;
  settleTimes();
  for (const tr of P().tracks) if (!tr.locked) clearRange(tr.id, a, b);
  ed.normalizeLinks();
  return b - a;
}
// Extract: the same, and closes the gap.
export function extractRange(a, b) {
  a = q(Math.max(0, a)); b = q(b);
  return b - a > EPS ? ed.rippleRange(a, b) : 0;
}

// ---------- markers ----------
// One marker per frame: asking for a second one at the same time returns the first.
export function addMarker(t, name = '') {
  t = q(Math.max(0, t));
  const markers = (P().markers ||= []);
  const at = markers.find((m) => Math.abs(m.t - t) < EPS);
  if (at) return at;
  const m = { id: uid(), t, name: String(name), color: 'green' };
  markers.push(m);
  markers.sort((x, y) => x.t - y.t);
  return m;
}
export function removeMarker(id) {
  const n = (P().markers || []).length;
  P().markers = (P().markers || []).filter((m) => m.id !== id);
  return P().markers.length < n;
}
export function moveMarker(id, t) {
  const m = (P().markers || []).find((x) => x.id === id);
  if (!m) return false;
  m.t = q(Math.max(0, t));
  P().markers.sort((x, y) => x.t - y.t);
  return true;
}

// ---------- sequence In and Out ----------
// Setting one mark on the wrong side of the other clears the other, as there is no range left.
export function setMark(which, t) {
  const marks = (P().marks ||= { in: null, out: null });
  marks[which] = t == null ? null : q(Math.max(0, t));
  const other = which === 'in' ? 'out' : 'in';
  if (marks.in != null && marks.out != null && marks.out <= marks.in + EPS) marks[other] = null;
  return marks;
}
export function clearMarks() {
  P().marks = { in: null, out: null };
}
// The marked range as [in, out], or null when it is not fully set.
export function markedRange() {
  const m = P().marks;
  return m && m.in != null && m.out != null && m.out > m.in + EPS ? [m.in, m.out] : null;
}

// ---------- tracks ----------
// A new video track on top and a new audio track at the bottom.
export function addTrackPair() {
  const tracks = P().tracks;
  const mk = (kind, letter) => {
    let n = tracks.filter((t) => t.kind === kind).length + 1;
    while (tracks.some((t) => t.id === letter + n)) n++;
    return { id: letter + n, kind, name: letter + n, hidden: false, muted: false, solo: false, locked: false };
  };
  const v = mk('video', 'V'), a = mk('audio', 'A');
  tracks.unshift(v);
  tracks.push(a);
  return [v.id, a.id];
}
