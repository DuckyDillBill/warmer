// Fingertip MARKER tracking: a small bright sticker (blue or pink) on the fingernail.
// Why: hand tracking finds the palm first, so with the palm out of view there is no finger.
// A colored marker can be found directly in every frame, palm or no palm. (Assistive camera
// systems like CamIO track a marked stylus for the same reason.)
//
// No setup: a BLUE or PINK nail (polish or sticker) is looked for directly from the first frame, even if
// hand tracking never finds the hand. Once a nail-sized blob is seen in the same place a few frames in a
// row, its exact hue is locked. While the hand IS detected we also learn the color at the fingertip
// (any strongly non-skin color). Only small, nail-sized blobs count, so a big blue button on screen is
// never mistaken for the nail. Bare-hand tracking stays as the fallback.
type P = { x: number; y: number };

const W = 320; // working resolution (16:9)
const H = 180;
const HUE_TOL = 16; // degrees
const MIN_SAT = 0.38;
const MIN_VAL = 0.25;
const MIN_PIXELS = 5;
const LOCK_FRAMES = 6; // consecutive saturated samples at the fingertip to lock a marker color
const WINDOW = 40; // px search window around the last position
const LOST_FULL_SCAN_MS = 800; // after this long without a match, scan the whole frame
// Built-in nail colors, looked for before any marker is locked: blue and pink polish / stickers.
const PRESET_HUES = [215, 325];
const PRESET_MIN_SAT = 0.45;
const PRESET_MIN_VAL = 0.3;
const PRESET_LOCK_FRAMES = 4; // seen this many frames in a row, near the same spot → lock its hue
// A nail at working resolution is roughly 3–20 px across. Anything that fills the area around it is part of
// something bigger (a button, a logo), not a nail.
const MAX_NAIL_PIXELS = 260;

export class MarkerTracker {
  private canvas = document.createElement('canvas');
  private ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
  hue: number | null = null; // locked marker hue (degrees)
  private candidateHue: number[] = [];
  private notMarker = 0;
  private pos: { x: number; y: number } | null = null;
  private lastSeen = 0;
  private presetRun = 0; // consecutive frames a preset-colored nail was found
  private presetHues: number[] = [];

  constructor() {
    this.canvas.width = W;
    this.canvas.height = H;
  }

  get locked() {
    return this.hue !== null;
  }

  /** While MediaPipe sees the hand: sample the color at the fingertip to (re)learn the marker. */
  calibrate(video: HTMLVideoElement, tip: P, knuckle: P) {
    // Sample a little in from the very tip, toward the last knuckle (where a nail sticker sits).
    const sx = Math.round((tip.x * 0.7 + knuckle.x * 0.3) * W);
    const sy = Math.round((tip.y * 0.7 + knuckle.y * 0.3) * H);
    if (sx < 2 || sy < 2 || sx >= W - 2 || sy >= H - 2) return;
    // drawImage source coords are in video pixels: rescale from the working resolution.
    const vx = (sx / W) * video.videoWidth;
    const vy = (sy / H) * video.videoHeight;
    this.ctx.drawImage(video, vx - 3, vy - 3, 6, 6, 0, 0, 6, 6);
    const px = this.ctx.getImageData(0, 0, 6, 6).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < px.length; i += 4) {
      r += px[i];
      g += px[i + 1];
      b += px[i + 2];
    }
    const n = px.length / 4;
    const [h, s, v] = hsv(r / n, g / n, b / n);
    const markerLike = s > 0.45 && v > 0.3 && !(h < 45 || h > 340); // saturated and not skin/red-orange
    if (markerLike) {
      this.notMarker = 0;
      this.candidateHue.push(h);
      if (this.candidateHue.length > LOCK_FRAMES) this.candidateHue.shift();
      if (this.candidateHue.length === LOCK_FRAMES) {
        const sorted = [...this.candidateHue].sort((a, b) => a - b);
        const spread = hueDist(sorted[0], sorted[sorted.length - 1]);
        if (spread < 25) this.hue = sorted[sorted.length >> 1];
      }
    } else {
      this.candidateHue = [];
      // Marker taken off: the fingertip has looked like plain skin for a while.
      if (++this.notMarker > 45) this.hue = null;
    }
  }

  /** Find the marker in this frame. Returns its center (normalized) or null. */
  find(video: HTMLVideoElement, now: number): P | null {
    const locked = this.hue !== null;
    const hues = locked ? [this.hue!] : PRESET_HUES;
    const minSat = locked ? MIN_SAT : PRESET_MIN_SAT;
    const minVal = locked ? MIN_VAL : PRESET_MIN_VAL;
    this.ctx.drawImage(video, 0, 0, W, H);
    const px = this.ctx.getImageData(0, 0, W, H).data;
    const full = !this.pos || now - this.lastSeen > LOST_FULL_SCAN_MS;
    // Whole pixels only: pos is fractional (a centroid), and a fractional index reads nothing from the image.
    const px0 = full ? 0 : Math.round(this.pos!.x), py0 = full ? 0 : Math.round(this.pos!.y);
    const x0 = full ? 0 : Math.max(0, px0 - WINDOW);
    const x1 = full ? W - 1 : Math.min(W - 1, px0 + WINDOW);
    const y0 = full ? 0 : Math.max(0, py0 - WINDOW);
    const y1 = full ? H - 1 : Math.min(H - 1, py0 + WINDOW);
    const isMatch = (p: number): number => {
      const [h, s, v] = hsv(px[p], px[p + 1], px[p + 2]);
      if (s < minSat || v < minVal) return -1;
      for (const hue of hues) if (hueDist(h, hue) <= HUE_TOL) return h;
      return -1;
    };

    // Vote matching pixels into 8x8 cells.
    const CELL = 8;
    const cols = Math.ceil(W / CELL);
    const rows = Math.ceil(H / CELL);
    const votes = new Uint16Array(cols * rows);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (isMatch((y * W + x) * 4) >= 0) votes[((y / CELL) | 0) * cols + ((x / CELL) | 0)]++;
      }
    }
    // Best cells first; take the first one that is nail-sized (not part of a big colored area).
    const order: number[] = [];
    for (let i = 0; i < votes.length; i++) if (votes[i] >= MIN_PIXELS) order.push(i);
    order.sort((a, b) => votes[b] - votes[a]);
    // Cells inside a big colored area get rejected below; mark their surroundings so we skip past them fast.
    const rejected = new Uint8Array(votes.length);
    for (const best of order) {
      if (rejected[best]) continue;
      const cx = (best % cols) * CELL + CELL / 2;
      const cy = ((best / cols) | 0) * CELL + CELL / 2;
      let sx = 0, sy = 0, n = 0, hueSum = 0;
      for (let y = Math.max(0, cy - 12); y < Math.min(H, cy + 12); y++) {
        for (let x = Math.max(0, cx - 12); x < Math.min(W, cx + 12); x++) {
          const h = isMatch((y * W + x) * 4);
          if (h >= 0) { sx += x; sy += y; n++; hueSum += h; }
        }
      }
      const rejectAround = () => {
        const bc = best % cols, br = (best / cols) | 0;
        for (let r = br - 2; r <= br + 2; r++) for (let c = bc - 2; c <= bc + 2; c++) if (r >= 0 && r < rows && c >= 0 && c < cols) rejected[r * cols + c] = 1;
      };
      if (n < MIN_PIXELS) continue;
      if (n > MAX_NAIL_PIXELS) { rejectAround(); continue; }
      // Ring check: a nail is a small island. Lots of the same color just outside it = a bigger object.
      let ring = 0;
      for (let y = Math.max(0, cy - 24); y < Math.min(H, cy + 24); y += 2) {
        for (let x = Math.max(0, cx - 24); x < Math.min(W, cx + 24); x += 2) {
          if (Math.abs(x - cx) < 13 && Math.abs(y - cy) < 13) continue;
          if (isMatch((y * W + x) * 4) >= 0) ring++;
        }
      }
      if (ring > n / 3 + 6) { rejectAround(); continue; }
      const pos = { x: sx / n, y: sy / n };
      if (!locked) this.notePreset(pos, hueSum / n);
      this.pos = pos;
      this.lastSeen = now;
      return { x: pos.x / W, y: pos.y / H };
    }
    if (!locked) this.presetRun = 0;
    return null;
  }

  /** A preset-colored nail seen in about the same place several frames in a row → lock its real hue. */
  private notePreset(pos: { x: number; y: number }, hue: number) {
    const near = this.pos && Math.hypot(pos.x - this.pos.x, pos.y - this.pos.y) < 20;
    this.presetRun = near ? this.presetRun + 1 : 1;
    this.presetHues = near ? [...this.presetHues.slice(-5), hue] : [hue];
    if (this.presetRun >= PRESET_LOCK_FRAMES) {
      const sorted = [...this.presetHues].sort((a, b) => a - b);
      this.hue = sorted[sorted.length >> 1];
    }
  }
}

function hsv(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max ? d / max : 0, max];
}

function hueDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}
