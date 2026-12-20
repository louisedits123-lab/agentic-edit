// Audio meters: the left and right output level while playing, drawn the way a desktop editor shows them.
// Two segmented bars that turn yellow above -12 dB and red above -3 dB, a dB scale beside them when there
// is room, a peak line that holds for a moment and then falls, and two clip lights that stay red until
// clicked. It draws only while something moves: nothing runs while the timeline is idle.

import { state, on } from './store.js';
import { getLevels } from './player.js';
import { h } from './ui.js';

const FLOOR = -60;                            // dB at the bottom of the bars
const TICKS = [0, -6, -12, -18, -24, -36, -48];
const FALL = 40;                              // dB per second a bar falls back
const HOLD_MS = 1500;                         // how long a peak line stays put
const HOLD_FALL = 30;                         // dB per second a peak line falls after that

// Where everything goes in a meter of width × height CSS pixels. All numbers are device pixels, so edges
// stay sharp. A bar is a stack of `count` segments, `pitch` apart, each `lit` tall, from `top` (0 dB) to `bottom`.
export function meterLayout(width, height, dpr = 1) {
  const px = (v) => Math.max(1, Math.round(v * dpr));
  const W = Math.round(width * dpr), H = Math.round(height * dpr);
  const pad = px(3), gap = px(1), pitch = px(3), lit = px(2), lightH = px(5);
  const scale = width >= 30;                   // room for the dB numbers
  const barW = Math.max(px(2), Math.floor((W - 2 * pad - gap - (scale ? px(15) : 0)) / 2));
  const top = pad + lightH + px(3);
  const count = Math.max(1, Math.floor((H - pad - top + pitch - lit) / pitch));
  const bottom = top + count * pitch - (pitch - lit);
  return {
    W, H, unit: px(1), barW, x: [pad, pad + barW + gap], lightY: pad, lightH, top, bottom, pitch, lit, count,
    scale, scaleX: pad + 2 * barW + gap, font: 8.5 * dpr,
  };
}

const toDb = (peak) => (peak > 0 ? Math.max(FLOOR, Math.min(0, 20 * Math.log10(peak))) : FLOOR);

// The player measures a mono mix on its left channel only, although both speakers play it. Show it on
// both bars: a real stereo mix never has sound on one side and exactly nothing on the other.
function outputLevels() {
  const [left, right] = getLevels();
  return right === 0 && left > 0 ? [left, left] : [left, right];
}

export function initMeters(root) {
  if (!root) return;
  const canvas = h('canvas', { class: 'meter-canvas', role: 'img', 'aria-label': 'Audio level meters, left and right' });
  const lights = h('button', {
    type: 'button', class: 'meter-clip', id: 'meter-clip', 'data-clipped': '',
    title: 'Clip lights: red after the sound reached 0 dB. Click to reset.', 'aria-label': 'Reset the clip lights',
  });
  root.classList.add('meter');
  root.append(canvas, lights);
  const g = canvas.getContext('2d');

  const level = [FLOOR, FLOOR], hold = [FLOOR, FLOOR], heldAt = [0, 0], clipped = [false, false];
  let L = null;               // layout, or null while the meter has no size
  let strips = null;          // one bar with every segment lit, and one with every segment dim
  let ink = null;             // colours, read from the stylesheet
  let raf = 0, last = 0;

  const zone = (db) => (db >= -3 ? ink.high : db >= -12 ? ink.mid : ink.low);
  const span = () => L.bottom - L.top;
  const segmentDb = (k) => FLOOR - FLOOR * ((k * L.pitch) / span());                // dB at the foot of segment k
  const segmentsLit = (db) => Math.min(L.count, Math.ceil(((db - FLOOR) / -FLOOR) * (span() / L.pitch) - 1e-9));
  const yOf = (db) => L.bottom - ((db - FLOOR) / -FLOOR) * span();

  function layout() {
    const css = getComputedStyle(root);
    const dpr = window.devicePixelRatio || 1;
    L = root.clientWidth >= 8 && root.clientHeight >= 40 ? meterLayout(root.clientWidth, root.clientHeight, dpr) : null;
    if (!L) return;
    ink = {
      low: css.getPropertyValue('--meter-low').trim(), mid: css.getPropertyValue('--meter-mid').trim(), high: css.getPropertyValue('--meter-high').trim(),
      track: css.getPropertyValue('--meter-track').trim(), text: css.color, font: css.fontFamily,
    };
    canvas.width = L.W; canvas.height = L.H;
    const strip = (alpha) => {
      const c = document.createElement('canvas');
      c.width = L.barW; c.height = L.H;
      const s = c.getContext('2d');
      s.fillStyle = ink.track;
      s.fillRect(0, L.top, L.barW, span());
      s.globalAlpha = alpha;
      for (let k = 0; k < L.count; k++) {
        s.fillStyle = zone(segmentDb(k));
        s.fillRect(0, L.bottom - k * L.pitch - L.lit, L.barW, L.lit);
      }
      return c;
    };
    strips = { lit: strip(1), dim: strip(0.16) };
    drawScale();
    drawBars();
  }

  // The numbers never change, so they are drawn once per size, not once per frame.
  function drawScale() {
    if (!L.scale) return;
    g.font = `${L.font}px ${ink.font}`;
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    g.fillStyle = ink.text;
    let below = -Infinity;   // a label that would touch the one above it is left out
    for (const db of TICKS) {
      const y = Math.round(yOf(db));
      if (y - below < L.font + L.unit || y + L.font / 2 > L.H) continue;
      below = y;
      g.fillText(String(db), L.W - 2 * L.unit, y + L.unit);
    }
  }

  function drawBars() {
    if (!L) return;
    for (let i = 0; i < 2; i++) {
      const x = L.x[i];
      g.drawImage(strips.dim, x, 0);
      const n = segmentsLit(level[i]);
      if (n > 0) {
        const y = L.bottom - (n - 1) * L.pitch - L.lit;
        g.drawImage(strips.lit, 0, y, L.barW, L.bottom - y, x, y, L.barW, L.bottom - y);
      }
      const peak = segmentsLit(hold[i]);
      if (peak > 0) {
        g.fillStyle = zone(segmentDb(peak - 1));
        g.fillRect(x, L.bottom - (peak - 1) * L.pitch - L.lit, L.barW, L.lit);
      }
      g.fillStyle = ink.track;
      g.fillRect(x, L.lightY, L.barW, L.lightH);
      g.globalAlpha = clipped[i] ? 1 : 0.22;
      g.fillStyle = ink.high;
      g.fillRect(x, L.lightY, L.barW, L.lightH);
      g.globalAlpha = 1;
    }
  }

  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const peaks = outputLevels();
    let moving = state.playing;
    for (let i = 0; i < 2; i++) {
      level[i] = Math.max(toDb(peaks[i]), level[i] - FALL * dt);   // jump up at once, fall back smoothly
      if (level[i] >= hold[i]) { hold[i] = level[i]; heldAt[i] = now; }
      else if (now - heldAt[i] > HOLD_MS) hold[i] = Math.max(level[i], hold[i] - HOLD_FALL * dt);
      if (peaks[i] >= 1 && !clipped[i]) { clipped[i] = true; lights.dataset.clipped = (clipped[0] ? 'L' : '') + (clipped[1] ? 'R' : ''); }
      if (level[i] > FLOOR || hold[i] > FLOOR) moving = true;
    }
    drawBars();
    raf = moving ? requestAnimationFrame(frame) : 0;
  }
  // The loop starts when playback starts or stops and ends by itself once the bars and peak lines have settled.
  function wake() {
    if (raf) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }

  lights.addEventListener('click', () => {
    clipped[0] = clipped[1] = false;
    lights.dataset.clipped = '';
    drawBars();
  });
  on('playstate', wake);
  new ResizeObserver(layout).observe(root);
  // Moving the window to a screen with another pixel density changes nothing the observer sees.
  const watchDensity = () => matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
    .addEventListener('change', () => { layout(); watchDensity(); }, { once: true });
  watchDensity();
  if (state.playing) wake();
}
