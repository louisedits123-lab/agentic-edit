// Shared compositor: draws one layer of a frame. The Program monitor and the exporter both use it,
// so what you see is what you render.

let textRenderer = null;
// text.js registers itself here; it draws a text clip, handling its own position, scale and rotation.
export function setTextRenderer(fn) { textRenderer = fn; }

// Where a media layer sits in the frame, in sequence pixels: centre, drawn size, rotation in degrees.
// Scale 1 means "fits the frame" (or fills it, for fit: 'fill'), so it is the same for a small preview
// copy and its full-size original.
// clip.aspect (width / height), when set, is the shape the picture is cut to before it is placed: the
// middle of a wider or taller source fills that shape. A photo swapped for one of another shape then
// keeps the frame the cut was built with.
export function layerBox(clip, sw, sh, W, H) {
  const crop = cropTo(clip.aspect, sw, sh);
  const base = clip.fit === 'fill' ? Math.max(W / crop.w, H / crop.h) : Math.min(W / crop.w, H / crop.h);
  const s = base * (clip.scale || 1);
  return { cx: W / 2 + (clip.x || 0), cy: H / 2 + (clip.y || 0), w: crop.w * s, h: crop.h * s, rot: clip.rot || 0, crop };
}
// The part of a sw x sh source that is shown: all of it, or its middle cut to `aspect`.
function cropTo(aspect, sw, sh) {
  if (!(aspect > 0) || Math.abs(sw / sh / aspect - 1) < 0.002) return { x: 0, y: 0, w: sw, h: sh, whole: true };
  if (sw / sh > aspect) { const w = sh * aspect; return { x: (sw - w) / 2, y: 0, w, h: sh, whole: false }; }
  const h = sw / aspect;
  return { x: 0, y: (sh - h) / 2, w: sw, h, whole: false };
}

// source is { src, w, h } for picture clips and ignored for text clips. localT = seconds into the clip.
// px = output pixels per sequence pixel (under 1 on the monitor), so a keyed clip is never processed at a
// higher resolution than it is shown.
export function drawLayer(g, clip, source, W, H, localT, px = 1) {
  const alpha = clip.opacity ?? 1;
  if (alpha <= 0) return;
  g.save();
  if (alpha < 1) g.globalAlpha = alpha;
  if (clip.text) {
    if (textRenderer) textRenderer(g, clip, localT, W, H);
  } else if (source) {
    const b = layerBox(clip, source.w, source.h, W, H);
    const src = clip.key ? keyed(source.src, source.w, source.h, Math.round(b.w * px), clip.key) : source.src;
    g.translate(b.cx, b.cy);
    if (b.rot) g.rotate((b.rot * Math.PI) / 180);
    if (b.crop.whole) g.drawImage(src, -b.w / 2, -b.h / 2, b.w, b.h);
    else {
      const k = clip.key ? src.width / source.w : 1;   // a keyed picture is a smaller copy of the source
      g.drawImage(src, b.crop.x * k, b.crop.y * k, b.crop.w * k, b.crop.h * k, -b.w / 2, -b.h / 2, b.w, b.h);
    }
  }
  g.restore();
}

// Makes one colour see-through, for green-screen overlays such as a "subscribe" animation.
// Same maths as ffmpeg's colorkey with similarity 0.25 and blend 0.08.
let keyCanvas = null, keyCtx = null;
function keyed(src, sw, sh, drawnWidth, hex) {
  const w = Math.max(2, Math.min(sw, drawnWidth, 1920));
  const h = Math.max(2, Math.round((w * sh) / sw));
  if (!keyCanvas) { keyCanvas = document.createElement('canvas'); keyCtx = keyCanvas.getContext('2d', { willReadFrequently: true }); }
  if (keyCanvas.width !== w || keyCanvas.height !== h) { keyCanvas.width = w; keyCanvas.height = h; }
  keyCtx.clearRect(0, 0, w, h);
  keyCtx.drawImage(src, 0, 0, w, h);
  const img = keyCtx.getImageData(0, 0, w, h);
  const d = img.data;
  const n = parseInt(hex.slice(1), 16);
  const kr = (n >> 16) & 255, kg = (n >> 8) & 255, kb = n & 255;
  const SIM = 0.25, BLEND = 0.08, norm = 1 / (255 * Math.sqrt(3));
  // Squared distances are compared first: only pixels on the soft edge need a square root.
  const inside = (SIM / norm) ** 2, edge = ((SIM + BLEND) / norm) ** 2;
  for (let i = 0; i < d.length; i += 4) {
    const dr = d[i] - kr, dg = d[i + 1] - kg, db = d[i + 2] - kb;
    const d2 = dr * dr + dg * dg + db * db;
    if (d2 < inside) d[i + 3] = 0;
    else if (d2 < edge) d[i + 3] = (d[i + 3] * (Math.sqrt(d2) * norm - SIM)) / BLEND;
  }
  keyCtx.putImageData(img, 0, 0);
  return keyCanvas;
}
