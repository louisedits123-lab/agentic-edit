// Editing operations. Each one changes state.project in place; the caller commits.

import { state, emit, EPS, uid, q, fps, clipEnd, clipById, trackById, mediaById, trackOf, mediaOf } from './store.js';

const P = () => state.project;

export const onTrack = (trackId, exclude) =>
  P().clips.filter((c) => c.trackId === trackId && !(exclude && exclude.has(c.id))).sort((a, b) => a.start - b.start);

export const partners = (clip) =>
  clip.linkId ? P().clips.filter((c) => c.linkId === clip.linkId && c.id !== clip.id) : [];

export function withPartners(ids) {
  const out = new Set(ids);
  for (const id of ids) {
    const c = clipById(id);
    if (c) for (const p of partners(c)) out.add(p.id);
  }
  return out;
}

// A copy of a clip under a new id. Text settings are copied too, so editing one title never changes another.
const duplicate = (clip, patch) => ({ ...clip, text: clip.text ? JSON.parse(JSON.stringify(clip.text)) : null, id: uid(), ...patch });

export function removeClips(ids) {
  const set = new Set(ids);
  P().clips = P().clips.filter((c) => !set.has(c.id));
  normalizeLinks();
}

// A link needs at least two clips.
export function normalizeLinks() {
  const count = new Map();
  for (const c of P().clips) if (c.linkId) count.set(c.linkId, (count.get(c.linkId) || 0) + 1);
  for (const c of P().clips) if (c.linkId && count.get(c.linkId) < 2) c.linkId = null;
}

export function setLinked(ids, linked) {
  const clips = [...ids].map(clipById).filter(Boolean);
  if (!linked) { for (const c of clips) c.linkId = null; normalizeLinks(); return; }
  if (clips.length < 2) return;
  const id = uid();
  for (const c of clips) c.linkId = id;
  normalizeLinks(); // a clip taken out of an older pair must not leave its partner linked to nothing
}

// ---------- split ----------
function splitClip(clip, t) {
  const f = 1 / fps();
  if (t < clip.start + f - EPS || t > clipEnd(clip) - f + EPS) return null;
  const right = duplicate(clip, { start: t, in: q(clip.in + (t - clip.start)), dur: q(clipEnd(clip) - t) });
  clip.dur = q(t - clip.start);
  P().clips.push(right);
  return right;
}

// Cuts every given clip at time t. Linked halves stay linked to each other.
export function splitAt(ids, t) {
  t = q(t);
  const relink = new Map();
  const rights = [];
  for (const id of ids) {
    const c = clipById(id);
    if (!c || trackOf(c).locked) continue;
    const r = splitClip(c, t);
    if (!r) continue;
    if (r.linkId) {
      if (!relink.has(r.linkId)) relink.set(r.linkId, uid());
      r.linkId = relink.get(r.linkId);
    }
    rights.push(r);
  }
  normalizeLinks();
  return rights;
}

export const clipsAt = (t) => P().clips.filter((c) => c.start < t - EPS && clipEnd(c) > t + EPS);

// ---------- overwrite ----------
// Clears [start, end) on a track: clips inside go, clips that cross the edges are trimmed.
// Times are snapped to frames on the way in and out: a sum such as start + dur can be a hair off the
// frame it means, and an edge compared exactly would then leave a zero-length sliver behind.
export function overwrite(trackId, start, end, exclude) {
  start = q(start); end = q(end);
  for (const c of onTrack(trackId, exclude)) {
    const ce = clipEnd(c);
    if (ce <= start + EPS || c.start >= end - EPS) continue;
    const headStays = c.start < start - EPS, tailStays = ce > end + EPS;
    if (!headStays && !tailStays) {
      P().clips.splice(P().clips.indexOf(c), 1);
    } else if (headStays && tailStays) {
      P().clips.push(duplicate(c, { linkId: null, start: end, in: q(c.in + (end - c.start)), dur: q(ce - end) }));
      c.dur = q(start - c.start);
    } else if (headStays) {
      c.dur = q(start - c.start);
    } else {
      c.in = q(c.in + (end - c.start)); c.dur = q(ce - end); c.start = end;
    }
  }
}

// ---------- ripple ----------
// Moves everything that starts at or after `from` left by up to `amount`, as far as every track allows.
export function rippleShift(from, amount) {
  if (amount <= EPS) return 0;
  let allowed = amount;
  const movers = [];
  for (const tr of P().tracks) {
    if (tr.locked) continue;
    const list = onTrack(tr.id);
    const moving = list.filter((c) => c.start >= from - EPS);
    if (!moving.length) continue;
    let prevEnd = 0;
    for (const c of list) if (c.start < from - EPS) prevEnd = Math.max(prevEnd, clipEnd(c));
    allowed = Math.min(allowed, moving[0].start - prevEnd);
    movers.push(...moving);
  }
  allowed = Math.max(0, q(allowed));
  if (allowed > EPS) for (const c of movers) c.start = q(c.start - allowed);
  return allowed;
}

// Removes the time range [s, e) from every unlocked track and closes it up, the way a ripple edit does:
// clips after it move left, clips inside it go, and a clip that runs across it (a music bed, a logo)
// simply gets shorter. Locked tracks are left alone.
export function rippleRange(s, e) {
  const amount = q(e - s);
  if (amount <= EPS) return 0;
  for (const tr of P().tracks) {
    if (tr.locked) continue;
    for (const c of onTrack(tr.id)) {
      const ce = clipEnd(c);
      if (ce <= s + EPS) continue;
      if (c.start >= e - EPS) c.start = q(c.start - amount);
      else if (c.start >= s - EPS && ce <= e + EPS) P().clips.splice(P().clips.indexOf(c), 1);
      else if (c.start < s - EPS && ce > e + EPS) c.dur = q(c.dur - amount);
      else if (c.start < s - EPS) c.dur = q(s - c.start);
      else { const d = e - c.start; c.in = q(c.in + d); c.dur = q(c.dur - d); c.start = q(s); }
    }
  }
  normalizeLinks();
  return amount;
}

export function rippleDelete(ids) {
  const clips = [...ids].map(clipById).filter((c) => c && !trackOf(c).locked);
  const ranges = mergeRanges(clips.map((c) => [c.start, clipEnd(c)]));
  removeClips(clips.map((c) => c.id));
  let closed = 0;
  for (const [s, e] of ranges.sort((x, y) => y[0] - x[0])) closed += rippleRange(s, e);
  return { wanted: closed, closed };
}

// Closes an empty stretch on one track. If other tracks only run straight across it, the time is
// removed everywhere; if they have clips starting or ending inside it, those are not cut: everything
// after just moves left as far as it can.
export function closeGap(g) {
  const wanted = q(g.end - g.start);
  const blocked = P().clips.some((c) => {
    const tr = trackOf(c);
    if (c.trackId === g.trackId || tr.locked) return false;
    const ce = clipEnd(c);
    if (ce <= g.start + EPS || c.start >= g.end - EPS) return false;
    return !(c.start <= g.start + EPS && ce >= g.end - EPS);
  });
  return { wanted, closed: blocked ? rippleShift(g.end, wanted) : rippleRange(g.start, g.end) };
}

function mergeRanges(ranges) {
  const out = [];
  for (const r of ranges.sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + EPS) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

// Q and W: trim the clip under the playhead from its previous (or to its next) cut, and close the gap.
// Returns where the playhead should go, or null if there was nothing to trim.
export function rippleTrim(side, t, selIds) {
  let cands = clipsAt(t).filter((c) => !trackOf(c).locked);
  if (selIds && selIds.size) {
    const picked = cands.filter((c) => selIds.has(c.id));
    if (picked.length) cands = picked;
  }
  if (!cands.length) return null;
  if (side === 'prev') {
    const edit = Math.max(...cands.map((c) => c.start));
    rippleRange(edit, t);
    return edit;
  }
  rippleRange(t, Math.min(...cands.map(clipEnd)));
  return t;
}

// ---------- move / copy ----------
// moves: [{ id, start, trackId }]. With copy, the originals stay and copies land at the new place.
export function applyMove(moves, copy) {
  let targets;
  if (copy) {
    const linkMap = new Map();
    targets = moves.map((m) => {
      const c = duplicate(clipById(m.id), { start: q(m.start), trackId: m.trackId });
      if (c.linkId) {
        if (!linkMap.has(c.linkId)) linkMap.set(c.linkId, uid());
        c.linkId = linkMap.get(c.linkId);
      }
      return c;
    });
  } else {
    targets = moves.map((m) => {
      const c = clipById(m.id);
      c.start = q(m.start); c.trackId = m.trackId;
      return c;
    });
  }
  const ex = new Set(targets.map((c) => c.id));
  for (const c of targets) overwrite(c.trackId, c.start, clipEnd(c), ex);
  if (copy) P().clips.push(...targets);
  normalizeLinks();
  return targets.map((c) => c.id);
}

// ---------- trim ----------
// How far (in seconds) the given edge of a clip may move: [min, max].
export function trimRange(clip, side, ignore) {
  const f = 1 / fps();
  const m = mediaOf(clip);
  const still = !m || m.kind === 'image';
  const others = onTrack(clip.trackId, ignore).filter((c) => c.id !== clip.id);
  if (side === 'l') {
    let prevEnd = 0;
    for (const c of others) if (clipEnd(c) <= clip.start + EPS) prevEnd = Math.max(prevEnd, clipEnd(c));
    const room = Math.min(clip.start - prevEnd, still ? Infinity : clip.in);
    return [-room, clip.dur - f];
  }
  let nextStart = Infinity;
  for (const c of others) if (c.start >= clipEnd(clip) - EPS) nextStart = Math.min(nextStart, c.start);
  const mediaRoom = still ? Infinity : Math.max(0, mediaLength(m) - clip.in - clip.dur);
  return [-(clip.dur - f), Math.min(nextStart - clipEnd(clip), mediaRoom)];
}
export function applyTrim(clip, side, d) {
  if (side === 'l') { clip.start = q(clip.start + d); clip.in = Math.max(0, q(clip.in + d)); clip.dur = q(clip.dur - d); }
  else clip.dur = q(clip.dur + d);
}
// Usable length of a media file on the timeline, in whole frames.
export const mediaLength = (m) => Math.max(1 / fps(), Math.floor(m.duration * fps() + EPS) / fps());

// ---------- frame rate ----------
// Snaps one track's clips (in time order) to the frame grid. Clips that touch keep touching: rounding
// each start and length on its own could open a one-frame gap between two clips, or stack them.
function snapToFrames(list) {
  const f = fps();
  const snap = (t) => Math.round(t * f + 1e-6) / f; // a time halfway between two frames always goes up
  let prevEnd = -Infinity;
  for (const c of list) {
    const end = snap(clipEnd(c));
    c.start = Math.max(snap(c.start), prevEnd);
    c.dur = Math.max(1 / f, q(end - c.start));
    c.in = snap(c.in);
    const m = mediaOf(c);
    if (m && m.kind !== 'image' && m.duration > 0) { // stay inside the file
      c.dur = Math.min(c.dur, mediaLength(m));
      c.in = Math.max(0, Math.min(c.in, q(mediaLength(m) - c.dur)));
    }
    prevEnd = q(clipEnd(c));
  }
}
// Moves every time in the project onto the frame grid of a new frame rate.
export function setFrameRate(f) {
  P().seq.fps = f;
  for (const tr of P().tracks) snapToFrames(onTrack(tr.id));
  for (const mk of P().markers) mk.t = q(mk.t);
  const marks = P().marks;
  if (marks.in != null) marks.in = q(marks.in);
  if (marks.out != null) marks.out = q(marks.out);
}

// ---------- insert ----------
// Which tracks a media item lands on when it is dropped on `trackId`: picture on a video track,
// sound on the audio track with the same number.
export function targetTracks(m, trackId) {
  const tr = trackById(trackId);
  const vTracks = P().tracks.filter((t) => t.kind === 'video').reverse(); // V1 first
  const aTracks = P().tracks.filter((t) => t.kind === 'audio');           // A1 first
  const idx = Math.max(0, (tr.kind === 'video' ? vTracks : aTracks).indexOf(tr));
  const hasV = m.kind !== 'audio';
  const hasA = m.kind === 'audio' || (m.kind === 'video' && m.hasAudio);
  return {
    v: hasV ? vTracks[Math.min(idx, vTracks.length - 1)] : null,
    a: hasA ? aTracks[Math.min(idx, aTracks.length - 1)] : null,
  };
}
export const placedLength = (m) => (m.kind === 'image' ? q(5) : mediaLength(m));

// The first video on an empty timeline sets the frame shape and frame rate, as a new sequence would.
const SEQ_RATES = [24, 25, 30, 50, 60];
function matchSequence(m) {
  if (P().clips.length || m.kind !== 'video' || !m.width || !m.height) return;
  const seq = P().seq;
  const changed = [];
  const r = m.width / m.height;
  if (Math.abs(r - seq.width / seq.height) >= 0.02) {
    const presets = [[1080, 1920], [1080, 1350], [1080, 1080], [1920, 1080]];
    const pick = presets.find(([w, h]) => Math.abs(w / h - r) < 0.02) || [Math.min(4096, m.width) & ~1, Math.min(4096, m.height) & ~1];
    seq.width = pick[0]; seq.height = pick[1];
    changed.push(`frame size ${pick[0]}×${pick[1]}`);
  }
  // 23.976 counts as 24, 29.97 as 30, 59.94 as 60: the nearest rate the sequence can have.
  const rate = m.fps > 0 ? SEQ_RATES.reduce((best, f) => (Math.abs(f - m.fps) < Math.abs(best - m.fps) ? f : best)) : 0;
  if (rate && Math.abs(rate - m.fps) < 0.6 && rate !== seq.fps) {
    setFrameRate(rate);
    changed.push(`${rate} fps`);
  }
  if (changed.length) emit('notice', `Sequence set to ${changed.join(' and ')} to match your first clip. Change it in Effect Controls with nothing selected.`);
}

// Places a media item at `start` on (or beside) the given track. Returns the new clip ids.
// opts.in / opts.dur place just part of the file (the Source monitor's In to Out).
export function insertMedia(m, trackId, start, opts = {}) {
  matchSequence(m);
  const { v, a } = targetTracks(m, trackId);
  const link = v && a ? uid() : null;
  const made = [];
  for (const track of [v, a]) {
    if (!track || track.locked) continue;
    made.push({
      id: uid(), mediaId: m.id, trackId: track.id, start: q(Math.max(0, start)), in: q(opts.in || 0), dur: opts.dur ? q(opts.dur) : placedLength(m),
      linkId: link, vol: 1, mute: false, fit: 'fit', scale: 1, x: 0, y: 0,
      key: null, rot: 0, opacity: 1, enabled: true, label: null, name: null, text: null,
    });
  }
  for (const c of made) overwrite(c.trackId, c.start, clipEnd(c));
  P().clips.push(...made);
  normalizeLinks();
  return made.map((c) => c.id);
}

// First track (V1/A1 upward) where the media fits at `start` without covering anything.
export function freeTrackFor(m, start) {
  const vTracks = P().tracks.filter((t) => t.kind === 'video').reverse();
  const aTracks = P().tracks.filter((t) => t.kind === 'audio');
  const dur = m.kind === 'image' ? 5 : m.duration;
  const free = (t) => t && !t.locked && !onTrack(t.id).some((c) => c.start < start + dur - EPS && clipEnd(c) > start + EPS);
  const hasV = m.kind !== 'audio';
  const hasA = m.kind === 'audio' || (m.kind === 'video' && m.hasAudio);
  const n = Math.max(vTracks.length, aTracks.length);
  for (let i = 0; i < n; i++) {
    const v = vTracks[Math.min(i, vTracks.length - 1)];
    const a = aTracks[Math.min(i, aTracks.length - 1)];
    if ((!hasV || free(v)) && (!hasA || free(a))) return hasV ? v : a;
  }
  return null;
}

// ---------- copy / paste ----------
export function paste(clips, t) {
  if (!clips.length) return [];
  const base = Math.min(...clips.map((c) => c.start));
  const at = q(t);
  const linkMap = new Map();
  const made = [];
  for (const src of clips) {
    const track = trackById(src.trackId);
    if (!track || track.locked || (!src.text && !mediaById(src.mediaId))) continue; // a text clip has no media
    const c = duplicate(src, { start: at + (src.start - base) });
    if (c.linkId) {
      if (!linkMap.has(c.linkId)) linkMap.set(c.linkId, uid());
      c.linkId = linkMap.get(c.linkId);
    }
    made.push(c);
  }
  // The clipboard may have been filled at another frame rate: put its times on today's frame grid.
  for (const tr of P().tracks) snapToFrames(made.filter((c) => c.trackId === tr.id).sort((a, b) => a.start - b.start));
  for (const c of made) overwrite(c.trackId, c.start, clipEnd(c));
  P().clips.push(...made);
  normalizeLinks();
  return made.map((c) => c.id);
}

// ---------- replace footage ----------
// Points clips at another media file, keeping their place and length on the timeline where possible.
export function replaceMedia(ids, m) {
  let n = 0;
  for (const id of ids) {
    const c = clipById(id);
    if (!c || c.text || trackOf(c).locked) continue; // a text clip has no footage to replace
    const kind = trackOf(c).kind;
    if (kind === 'video' && m.kind === 'audio') continue;
    if (kind === 'audio' && !(m.kind === 'audio' || (m.kind === 'video' && m.hasAudio))) continue;
    c.mediaId = m.id;
    c.in = 0;
    if (m.kind !== 'image') c.dur = Math.min(c.dur, mediaLength(m));
    n++;
  }
  return n;
}

// Cut points on the timeline, for stepping with the up and down arrows.
export function editPoints() {
  const pts = new Set([0]);
  for (const c of P().clips) { pts.add(q(c.start)); pts.add(q(clipEnd(c))); }
  return [...pts].sort((a, b) => a - b);
}
