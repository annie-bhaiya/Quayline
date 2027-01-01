// Pure-TypeScript glue around the PP-OCRv5 ONNX models: resize + normalise, DB post-processing to boxes, crop
// and rectify each box, CTC decoding, and line assembly. No I/O and no onnxruntime import, so it is unit-testable
// without the runtime. Every function here allocates its outputs; the caller zero-fills them after use.
// Parameters follow PaddleOCR's own pre/post-processing (DBPostProcess, CTCLabelDecode, get_rotate_crop_image)
// with RapidOCR's detector input size; deviations are commented where they are made.

export interface Pt { x: number; y: number }
/** A text box in SOURCE pixel coordinates (pixel centres at integer coordinates, as in OpenCV). */
export interface Box { tl: Pt; tr: Pt; br: Pt; bl: Pt }

export const DET = {
  minSide: 736,       // short side upscaled to at least this (RapidOCR's default limit_side_len/limit_type "min")
  maxSide: 1600,      // long side capped: ORT keeps activation memory (measured peak RSS 1.3 GB at 1600 vs 1.56 GB at 2048 on a 7.5 MP photo)
  thresh: 0.3,        // DBPostProcess defaults
  boxThresh: 0.6,
  unclipRatio: 1.5,
  minSize: 3,
  maxCandidates: 1000,
} as const;
export const REC = { height: 48, minWidth: 320, maxWidth: 3200, batch: 6 } as const;

// ---------------------------------------------------------------------------------------------- resizing

interface Taps { start: Int32Array; count: Int32Array; idx: Int32Array; wt: Float32Array }

/** 1-D resampling taps: bilinear (half-pixel centres) when enlarging, area-average when shrinking. */
function taps(n: number, N: number): Taps {
  const start = new Int32Array(N), count = new Int32Array(N);
  const idx: number[] = [], wt: number[] = [];
  const s = n / N;
  for (let o = 0; o < N; o++) {
    start[o] = idx.length;
    if (s <= 1) {
      const x = Math.min(n - 1, Math.max(0, (o + 0.5) * s - 0.5));
      const x0 = Math.floor(x), x1 = Math.min(n - 1, x0 + 1), f = x - x0;
      idx.push(x0, x1); wt.push(1 - f, f);
    } else {
      const a = o * s, b = Math.min(n, (o + 1) * s);
      for (let i = Math.floor(a); i < b; i++) {
        const w = Math.min(b, i + 1) - Math.max(a, i);
        if (w > 0) { idx.push(i); wt.push(w / (b - a)); }
      }
    }
    count[o] = idx.length - start[o]!;
  }
  return { start, count, idx: Int32Array.from(idx), wt: Float32Array.from(wt) };
}

/** Separable resize of an 8-bit (or float) grayscale image to W x H. Returns float values in 0..255. */
export function resizeGray(src: ArrayLike<number>, w: number, h: number, W: number, H: number): Float32Array {
  const tx = taps(w, W), ty = taps(h, H);
  const tmp = new Float32Array(W * h);
  for (let y = 0; y < h; y++) {
    const row = y * w, out = y * W;
    for (let x = 0; x < W; x++) {
      let v = 0;
      for (let k = tx.start[x]!, e = k + tx.count[x]!; k < e; k++) v += src[row + tx.idx[k]!]! * tx.wt[k]!;
      tmp[out + x] = v;
    }
  }
  const dst = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const out = y * W;
    for (let k = ty.start[y]!, e = k + ty.count[y]!; k < e; k++) {
      const row = ty.idx[k]! * W, f = ty.wt[k]!;
      for (let x = 0; x < W; x++) dst[out + x] += tmp[row + x]! * f;
    }
  }
  tmp.fill(0);
  return dst;
}

// ---------------------------------------------------------------------------------------------- detection

/** Detector input size: short side >= DET.minSide, long side <= DET.maxSide, both multiples of 32. */
export function detSize(w: number, h: number): { dw: number; dh: number } {
  let r = 1;
  if (Math.min(w, h) < DET.minSide) r = DET.minSide / Math.min(w, h);
  if (Math.max(w, h) * r > DET.maxSide) r = DET.maxSide / Math.max(w, h);
  return { dw: Math.max(32, Math.round((w * r) / 32) * 32), dh: Math.max(32, Math.round((h * r) / 32) * 32) };
}

// ImageNet mean/std on x/255, per channel (PaddleOCR's NormalizeImage). The grayscale value is replicated to the
// three channels, so channel order (BGR in Paddle) does not matter beyond using the right constants per plane.
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];

/** NCHW float32 tensor data [1, 3, dh, dw] for the DB detector. */
export function detTensor(gray: Uint8Array, w: number, h: number, dw: number, dh: number): Float32Array {
  const r = resizeGray(gray, w, h, dw, dh);
  const plane = dw * dh;
  const out = new Float32Array(3 * plane);
  for (let c = 0; c < 3; c++) {
    const m = MEAN[c]!, s = STD[c]!, o = c * plane;
    for (let i = 0; i < plane; i++) out[o + i] = (r[i]! / 255 - m) / s;
  }
  r.fill(0);
  return out;
}

const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/** Andrew's monotone chain. */
export function convexHull(pts: Pt[]): Pt[] {
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length < 3) return p;
  const lower: Pt[] = [], upper: Pt[] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, q) <= 0) lower.pop();
    lower.push(q);
  }
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

export interface Rect { cx: number; cy: number; ux: number; uy: number; w: number; h: number } // u: unit vector along w

/** Minimum-area enclosing rectangle (rotating calipers over the hull edges), like cv2.minAreaRect. */
export function minAreaRect(hull: Pt[]): Rect | null {
  if (hull.length < 2) return null;
  let best: Rect | null = null, bestArea = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!, b = hull[(i + 1) % hull.length]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len === 0) continue;
    const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of hull) {
      const pu = p.x * ux + p.y * uy, pv = -p.x * uy + p.y * ux;
      if (pu < minU) minU = pu; if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv; if (pv > maxV) maxV = pv;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (area < bestArea) {
      bestArea = area;
      const cu = (minU + maxU) / 2, cv = (minV + maxV) / 2;
      best = { cx: cu * ux - cv * uy, cy: cu * uy + cv * ux, ux, uy, w: maxU - minU, h: maxV - minV };
    }
  }
  return best;
}

/**
 * Corners of a rectangle with the axis closest to horizontal taken as the text direction (left to right) and its
 * normal pointing down. PaddleOCR orders minAreaRect corners by x instead; for text tilted by less than 45 degrees
 * both give the same box, and this one does not flip near-square boxes.
 */
export function rectCorners(r: Rect, grow = 0): Box {
  let ux = r.ux, uy = r.uy, L = r.w + 2 * grow, S = r.h + 2 * grow;
  if (Math.abs(uy) > Math.abs(ux)) { [ux, uy] = [-uy, ux]; [L, S] = [S, L]; } // the other axis is more horizontal
  if (ux < 0) { ux = -ux; uy = -uy; }
  const vx = -uy, vy = ux; // normal, pointing down (vy = ux >= 0)
  const hx = (ux * L) / 2, hy = (uy * L) / 2, kx = (vx * S) / 2, ky = (vy * S) / 2;
  return {
    tl: { x: r.cx - hx - kx, y: r.cy - hy - ky }, tr: { x: r.cx + hx - kx, y: r.cy + hy - ky },
    br: { x: r.cx + hx + kx, y: r.cy + hy + ky }, bl: { x: r.cx - hx + kx, y: r.cy - hy + ky },
  };
}

/** Mean probability inside the box polygon ("fast" box score). */
function boxScore(prob: Float32Array, w: number, h: number, b: Box): number {
  const q = [b.tl, b.tr, b.br, b.bl];
  const x0 = Math.max(0, Math.floor(Math.min(...q.map((p) => p.x)))), x1 = Math.min(w - 1, Math.ceil(Math.max(...q.map((p) => p.x))));
  const y0 = Math.max(0, Math.floor(Math.min(...q.map((p) => p.y)))), y1 = Math.min(h - 1, Math.ceil(Math.max(...q.map((p) => p.y))));
  let sum = 0, n = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const p = { x, y };
    let inside = true;
    for (let i = 0; i < 4 && inside; i++) if (cross(q[i]!, q[(i + 1) % 4]!, p) < -1e-6) inside = false; // clockwise in image coords
    if (inside) { sum += prob[y * w + x]!; n++; }
  }
  return n ? sum / n : 0;
}

/**
 * DB post-processing: threshold the probability map, take 8-connected components, fit a min-area rectangle to
 * each, drop small or low-scoring ones, expand ("unclip") by area * ratio / perimeter, and scale the corners
 * from the detector map (dw x dh) back to the source image (sw x sh).
 */
export function boxesFromProb(prob: Float32Array, dw: number, dh: number, sw: number, sh: number): Box[] {
  const n = dw * dh;
  const label = new Int32Array(n); // 0 = unvisited background/foreground; -1 = visited background
  const stack = new Int32Array(n);
  const out: Box[] = [];
  let comps = 0;
  for (let s = 0; s < n && comps < DET.maxCandidates; s++) {
    if (label[s] !== 0) continue;
    if (!(prob[s]! > DET.thresh)) { label[s] = -1; continue; }
    comps++;
    // flood fill, recording per-row min/max x (enough for the convex hull)
    const rows = new Map<number, [number, number]>();
    let sp = 0;
    stack[sp++] = s; label[s] = comps;
    while (sp > 0) {
      const i = stack[--sp]!, y = (i / dw) | 0, x = i - y * dw;
      const r = rows.get(y);
      if (!r) rows.set(y, [x, x]); else { if (x < r[0]) r[0] = x; if (x > r[1]) r[1] = x; }
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= dh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if ((dx === 0 && dy === 0) || xx < 0 || xx >= dw) continue;
          const j = yy * dw + xx;
          if (label[j] !== 0) continue;
          if (prob[j]! > DET.thresh) { label[j] = comps; stack[sp++] = j; } else label[j] = -1;
        }
      }
    }
    const pts: Pt[] = [];
    for (const [y, [a, b]] of rows) { pts.push({ x: a, y }); if (b !== a) pts.push({ x: b, y }); }
    const r = minAreaRect(convexHull(pts));
    if (!r || Math.min(r.w, r.h) < DET.minSize) continue;
    if (boxScore(prob, dw, dh, rectCorners(r)) < DET.boxThresh) continue;
    // Unclip: offsetting a rectangle outward by d (round joins) and re-fitting a min-area rectangle gives the
    // same rectangle grown by d on every side, so pyclipper is not needed.
    const d = (r.w * r.h * DET.unclipRatio) / (2 * (r.w + r.h));
    if (Math.min(r.w, r.h) + 2 * d < DET.minSize + 2) continue;
    const g = rectCorners(r, d);
    const fx = sw / dw, fy = sh / dh;
    const sc = (p: Pt): Pt => ({ x: Math.min(sw, Math.max(0, p.x * fx)), y: Math.min(sh, Math.max(0, p.y * fy)) });
    out.push({ tl: sc(g.tl), tr: sc(g.tr), br: sc(g.br), bl: sc(g.bl) });
  }
  label.fill(0);
  stack.fill(0);
  return out;
}

// ---------------------------------------------------------------------------------------------- crop + recognition

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

/** Width/height of the rectified crop (PaddleOCR get_rotate_crop_image). */
export function cropSize(b: Box): { cw: number; ch: number } {
  return {
    cw: Math.max(1, Math.trunc(Math.max(dist(b.tl, b.tr), dist(b.bl, b.br)))),
    ch: Math.max(1, Math.trunc(Math.max(dist(b.tl, b.bl), dist(b.tr, b.br)))),
  };
}

/**
 * Rectified crop of one box from the source grayscale image (bilinear, edges replicated). A crop at least 1.5x
 * taller than wide is rotated 90 degrees counter-clockwise, as PaddleOCR does for vertical text.
 */
export function cropBox(gray: Uint8Array, w: number, h: number, b: Box): { data: Uint8Array; w: number; h: number } {
  const { cw, ch } = cropSize(b);
  const out = new Uint8Array(cw * ch);
  const ax = (b.tr.x - b.tl.x) / cw, ay = (b.tr.y - b.tl.y) / cw;
  const bx = (b.bl.x - b.tl.x) / ch, by = (b.bl.y - b.tl.y) / ch;
  for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) {
    const sx = Math.min(w - 1, Math.max(0, b.tl.x + i * ax + j * bx));
    const sy = Math.min(h - 1, Math.max(0, b.tl.y + i * ay + j * by));
    const x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const fx = sx - x0, fy = sy - y0;
    const top = gray[y0 * w + x0]! * (1 - fx) + gray[y0 * w + x1]! * fx;
    const bot = gray[y1 * w + x0]! * (1 - fx) + gray[y1 * w + x1]! * fx;
    out[j * cw + i] = top * (1 - fy) + bot * fy + 0.5;
  }
  if (ch / cw < 1.5) return { data: out, w: cw, h: ch };
  const rot = new Uint8Array(cw * ch); // np.rot90: new (x', y') = (y, cw - 1 - x), size ch x cw
  for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) rot[(cw - 1 - i) * ch + j] = out[j * cw + i]!;
  out.fill(0);
  return { data: rot, w: ch, h: cw };
}

/** Width of the recogniser input for a batch (int(48 * max w/h ratio), at least 320, at most 3200). */
export function recWidth(crops: Array<{ w: number; h: number }>): number {
  let ratio = REC.minWidth / REC.height;
  for (const c of crops) ratio = Math.max(ratio, c.w / c.h);
  return Math.min(REC.maxWidth, Math.trunc(REC.height * ratio));
}

/** NCHW float32 [n, 3, 48, W]: aspect-preserving resize to height 48, x/127.5 - 1, zero padding on the right. */
export function recTensor(crops: Array<{ data: Uint8Array; w: number; h: number }>, W: number): Float32Array {
  const H = REC.height, plane = H * W;
  const out = new Float32Array(crops.length * 3 * plane);
  crops.forEach((c, n) => {
    const rw = Math.max(1, Math.min(W, Math.ceil((H * c.w) / c.h)));
    const r = resizeGray(c.data, c.w, c.h, rw, H);
    const base = n * 3 * plane;
    for (let y = 0; y < H; y++) for (let x = 0; x < rw; x++) {
      const v = r[y * rw + x]! / 127.5 - 1;
      out[base + y * W + x] = v; out[base + plane + y * W + x] = v; out[base + 2 * plane + y * W + x] = v;
    }
    r.fill(0);
  });
  return out;
}

/**
 * Greedy CTC decoding of [n, T, C] class probabilities: argmax per step, merge repeats, drop the blank (class 0).
 * Class k (1..dict.length) is dict[k-1]; class dict.length + 1 is the space. The line score is the mean
 * probability of the emitted characters (0 for an empty line), as PaddleOCR's CTCLabelDecode.
 * No dictionary or language-model correction of any kind.
 */
export function ctcDecode(p: Float32Array, n: number, T: number, C: number, dict: readonly string[]): Array<{ text: string; score: number }> {
  if (C !== dict.length + 2) throw new Error("class count does not match the dictionary");
  const res: Array<{ text: string; score: number }> = [];
  for (let s = 0; s < n; s++) {
    let text = "", sum = 0, k = 0, prev = -1;
    for (let t = 0; t < T; t++) {
      const o = (s * T + t) * C;
      let best = 0, bp = p[o]!;
      for (let c = 1; c < C; c++) if (p[o + c]! > bp) { bp = p[o + c]!; best = c; }
      if (best !== 0 && best !== prev) { text += best <= dict.length ? dict[best - 1]! : " "; sum += bp; k++; }
      prev = best;
    }
    res.push({ text, score: k ? sum / k : 0 });
  }
  return res;
}

// ---------------------------------------------------------------------------------------------- reading order

export interface Recognised { box: Box; text: string; score: number }

const medianOf = (a: number[]) => [...a].sort((x, y) => x - y)[(a.length - 1) >> 1]!;

/**
 * Reading order: box centres are rotated by the median text angle (so a tilted page reads like a straight one);
 * a box joins a line when its centre is within half the median text height of the line's median centre; boxes
 * more than twice the median text height (non-text blobs, page edges) each stay on a line of their own so they
 * cannot pull two text lines together. Lines are ordered top to bottom, boxes left to right inside a line, joined
 * with one space; one line per "\n". Every box with text is kept, whatever its score: dropping a low-scoring
 * line could hide a garbled second address from extract.ts. Returns the text and the mean line score (0-100).
 */
export function assemble(items: Recognised[]): { text: string; confidence: number } {
  const its = items
    .map((r) => ({ ...r, text: r.text.trim() }))
    .filter((r) => r.text.length > 0);
  if (its.length === 0) return { text: "", confidence: 0 };
  const geo = its.map((r) => {
    const cx = (r.box.tl.x + r.box.tr.x + r.box.br.x + r.box.bl.x) / 4;
    const cy = (r.box.tl.y + r.box.tr.y + r.box.br.y + r.box.bl.y) / 4;
    const len = dist(r.box.tl, r.box.tr), hgt = dist(r.box.tl, r.box.bl);
    return { r, cx, cy, len, hgt, ang: Math.atan2(r.box.tr.y - r.box.tl.y, r.box.tr.x - r.box.tl.x) };
  });
  const long = geo.filter((g) => g.len >= 2 * g.hgt);
  const angs = (long.length ? long : geo).map((g) => g.ang).sort((a, b) => a - b);
  const th = angs[angs.length >> 1]!;
  const c = Math.cos(th), s = Math.sin(th);
  const placed = geo
    .map((g) => ({ ...g, x: g.cx * c + g.cy * s, y: -g.cx * s + g.cy * c }))
    .sort((a, b) => a.y - b.y);
  const H = medianOf(geo.map((g) => g.hgt));
  const lines: Array<{ ys: number[]; blob: boolean; members: typeof placed }> = [];
  for (const g of placed) {
    const blob = g.hgt > 2 * H;
    let target: (typeof lines)[number] | null = null;
    if (!blob) {
      for (let i = lines.length - 1; i >= 0 && i >= lines.length - 4; i--) {
        const l = lines[i]!;
        if (!l.blob && Math.abs(g.y - medianOf(l.ys)) <= 0.5 * H) { target = l; break; }
      }
    }
    if (target) { target.ys.push(g.y); target.members.push(g); }
    else lines.push({ ys: [g.y], blob, members: [g] });
  }
  const text = lines
    .map((l) => ({ y: medianOf(l.ys), t: l.members.sort((a, b) => a.x - b.x).map((m) => m.r.text).join(" ") }))
    .sort((a, b) => a.y - b.y)
    .map((l) => l.t)
    .join("\n");
  const confidence = (100 * its.reduce((a, r) => a + r.score, 0)) / its.length;
  return { text, confidence };
}
