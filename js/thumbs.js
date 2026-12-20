// Thumbnails for the timeline, kept as decoded pictures ready to draw on a canvas.
//
// clipThumb(clip)  the frame at a video clip's in-point, so cuts from one long take can be told apart.
//                  Frames are grabbed one at a time from a hidden <video>; the newest request goes first,
//                  because that is what is on screen now.
// mediaThumb(id)   the media file's own small picture (stills, and video clips until their frame is in).
// Both return null until the picture is ready and emit 'thumb' when it is.

import { state, emit, on } from './store.js';
import { rt } from './media.js';

const HEIGHT = 72;        // stored thumbnail height in pixels
const MAX_FRAMES = 600;   // decoded clip frames kept; the least recently drawn go first
const MAX_WAITING = 80;   // requests kept while scrolling fast; older ones are dropped and asked again later

const frames = new Map();   // key -> { img, used, failed }; img is null while the frame is being grabbed
const waiting = [];         // { key, mediaId, t }, newest last
const stills = new Map();   // media id -> { src, img }
let busy = false;
let video = null;
let videoUrl = null;
let clock = 0;
let holdUntil = 0;

export const thumbKey = (c) => `${c.mediaId}@${c.in.toFixed(2)}`;

export function clipThumb(c) {
  const key = thumbKey(c);
  let entry = frames.get(key);
  if (!entry) {
    if (rt.get(c.mediaId)?.status !== 'ready') return null;
    entry = { img: null, used: 0 };
    frames.set(key, entry);
    waiting.push({ key, mediaId: c.mediaId, t: c.in });
    if (waiting.length > MAX_WAITING) frames.delete(waiting.shift().key);
    // Asked for while a frame is being painted: start the grabbing afterwards, not inside the paint.
    if (!busy) { busy = true; setTimeout(run, 0); }
  }
  entry.used = ++clock;
  return entry.img;
}

// Grabbing frames means seeking a second video decoder. The timeline calls this while the view is being
// scrolled or zoomed, so that work waits until the view has been still for a moment.
export function holdThumbs(ms = 160) {
  holdUntil = performance.now() + ms;
}

export function mediaThumb(mediaId) {
  const src = rt.get(mediaId)?.thumb;
  if (!src) return null;
  let entry = stills.get(mediaId);
  if (!entry || entry.src !== src) {
    entry = { src, img: null };
    stills.set(mediaId, entry);
    const img = new Image();
    const ready = (picture) => { entry.img = picture; emit('thumb', mediaId); };
    // Decoded ahead of time, so the first frame that paints it does not pay for the decoding.
    img.onload = () => createImageBitmap(img).then(ready, () => ready(img));
    img.src = src;
  }
  return entry.img;
}

// A file that was offline or unreadable may have been relinked: give its frames another try.
on('media', () => { for (const [key, e] of frames) if (e.failed) frames.delete(key); });
// Another project is replacing this one: forget every frame and let go of the file being read.
on('dropmedia', () => {
  for (const e of frames.values()) if (e.img && e.img.close) e.img.close();
  frames.clear(); stills.clear(); waiting.length = 0;
  if (video) { video.removeAttribute('src'); video.load(); videoUrl = null; }
});

function wait(el, names, ms) {
  return new Promise((resolve) => {
    const done = (e) => { clearTimeout(timer); for (const n of names) el.removeEventListener(n, done); resolve(e ? e.type : 'timeout'); };
    const timer = setTimeout(done, ms);
    for (const n of names) el.addEventListener(n, done);
  });
}
const sleep = (ms) => new Promise((f) => setTimeout(f, ms));

async function grab(job) {
  const r = rt.get(job.mediaId);
  if (!r || r.status !== 'ready' || !r.url) return null;
  if (!video) { video = document.createElement('video'); video.muted = true; video.preload = 'auto'; video.playsInline = true; }
  if (videoUrl !== r.url) {
    video.src = r.url; videoUrl = r.url;
    if ((await wait(video, ['loadedmetadata', 'error'], 8000)) !== 'loadedmetadata') { videoUrl = null; return null; }
  }
  video.currentTime = job.t + 0.02;
  if ((await wait(video, ['seeked', 'error'], 4000)) !== 'seeked' || !video.videoWidth) return null;
  if (video.readyState < 2) await wait(video, ['loadeddata', 'canplay'], 1500);
  const w = Math.max(1, Math.round((video.videoWidth / video.videoHeight) * HEIGHT));
  return createImageBitmap(video, { resizeWidth: w, resizeHeight: HEIGHT, resizeQuality: 'medium' });
}

function trim() {
  if (frames.size <= MAX_FRAMES) return;
  const ready = [...frames].filter(([, e]) => e.img).sort((a, b) => a[1].used - b[1].used);
  for (const [key, e] of ready.slice(0, frames.size - MAX_FRAMES)) { e.img.close?.(); frames.delete(key); }
}

async function run() {
  while (waiting.length) {
    // Seeking a second decoder steals time from playback and from scrolling: wait until they stop.
    if (state.playing) { await sleep(250); continue; }
    if (performance.now() < holdUntil) { await sleep(60); continue; }
    const job = waiting.pop();
    const entry = frames.get(job.key);
    if (!entry) continue;
    let img = null;
    try { img = await grab(job); } catch { img = null; }
    if (img) { entry.img = img; trim(); emit('thumb', job.key); }
    else entry.failed = true;              // kept, so a frame that cannot be read is not asked for on every repaint
    await sleep(0);
  }
  busy = false;
}
