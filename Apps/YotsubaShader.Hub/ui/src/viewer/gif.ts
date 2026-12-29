// Writes animated GIF files: 255 colours for each frame, with an ordered dither that does not flicker.
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v / 16 - 0.47) * 10);

export class Gif {
  private parts: Uint8Array<ArrayBuffer>[] = [];
  /** The frame before. What does not change is left as it was, which makes the file much smaller. */
  private last: Uint32Array | null = null;
  constructor(private width: number, private height: number, private hundredths: number) {
    const s = (v: number) => [v & 255, v >> 8];
    this.parts.push(new Uint8Array([...bytes('GIF89a'), ...s(width), ...s(height), 0x70, 0, 0, 0x21, 0xff, 11, ...bytes('NETSCAPE2.0'), 3, 1, 0, 0, 0]));
  }
  add(rgba: Uint8Array) {
    const { width, height } = this, { palette, find } = colours(rgba), pixels = new Uint8Array(width * height), now = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height), { last } = this;
    for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) {
      if (last && last[i] === now[i]) { pixels[i] = SAME; continue; }
      const d = BAYER[(y & 3) * 4 + (x & 3)];
      pixels[i] = find(rgba[i * 4] + d, rgba[i * 4 + 1] + d, rgba[i * 4 + 2] + d);
    }
    this.last = now.slice();
    this.parts.push(new Uint8Array([0x21, 0xf9, 4, 5, this.hundredths & 255, this.hundredths >> 8, SAME, 0, 0x2c, 0, 0, 0, 0, width & 255, width >> 8, height & 255, height >> 8, 0x87, ...palette, 8]), lzw(pixels));
  }
  end(): Blob { return new Blob([...this.parts, new Uint8Array([0x3b])], { type: 'image/gif' }); }
}
const bytes = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** The number that means «as in the frame before». */
const SAME = 255;

/** The 255 colours that describe the image best, splitting the box of colours with the widest range. */
function colours(rgba: Uint8Array): { palette: Uint8Array; find: (r: number, g: number, b: number) => number } {
  const counts = new Uint32Array(32768), sums = new Float64Array(32768 * 3);
  for (let i = 0; i < rgba.length; i += 4) {
    const k = ((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3);
    counts[k]++; sums[k * 3] += rgba[i]; sums[k * 3 + 1] += rgba[i + 1]; sums[k * 3 + 2] += rgba[i + 2];
  }
  const all: number[] = [];
  for (let k = 0; k < 32768; k++) if (counts[k]) all.push(k);
  type Box = { keys: number[]; axis: number; score: number };
  const part = (k: number, axis: number) => (k >> (10 - axis * 5)) & 31;
  const box = (keys: number[]): Box => {
    let axis = 0, wide = -1, n = 0;
    for (let a = 0; a < 3; a++) { let lo = 31, hi = 0; for (const k of keys) { const v = part(k, a); if (v < lo) lo = v; if (v > hi) hi = v; } if (hi - lo > wide) { wide = hi - lo; axis = a; } }
    for (const k of keys) n += counts[k];
    return { keys, axis, score: keys.length > 1 ? wide * Math.sqrt(n) : -1 };
  };
  const boxes = [box(all)];
  while (boxes.length < SAME) {
    let best = 0;
    for (let i = 1; i < boxes.length; i++) if (boxes[i].score > boxes[best].score) best = i;
    const b = boxes[best];
    if (b.score < 0) break;
    b.keys.sort((x, y) => part(x, b.axis) - part(y, b.axis));
    let half = 0, at = 0;
    for (const k of b.keys) half += counts[k];
    half /= 2;
    let n = 0;
    while (at < b.keys.length - 1 && n + counts[b.keys[at]] <= half) n += counts[b.keys[at++]];
    at = Math.max(1, at);
    boxes.splice(best, 1, box(b.keys.slice(0, at)), box(b.keys.slice(at)));
  }
  const palette = new Uint8Array(768);
  boxes.forEach((b, i) => {
    let n = 0; const s = [0, 0, 0];
    for (const k of b.keys) { n += counts[k]; for (let c = 0; c < 3; c++) s[c] += sums[k * 3 + c]; }
    for (let c = 0; c < 3; c++) palette[i * 3 + c] = Math.round(s[c] / Math.max(1, n));
  });
  const known = new Int16Array(32768).fill(-1), size = boxes.length, clip = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
  return { palette, find: (r, g, b) => {
    r = clip(r); g = clip(g); b = clip(b);
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let at = known[key];
    if (at < 0) {
      let best = Infinity;
      for (let i = 0; i < size; i++) { const x = r - palette[i * 3], y = g - palette[i * 3 + 1], z = b - palette[i * 3 + 2], d = x * x * 2 + y * y * 4 + z * z; if (d < best) { best = d; at = i; } }
      known[key] = at;
    }
    return at;
  } };
}

function lzw(pixels: Uint8Array): Uint8Array<ArrayBuffer> {
  let out = new Uint8Array(pixels.length + 1024), at = 0, bits = 0, held = 0, block = -1;
  const byte = (v: number) => {
    if (at + 2 >= out.length) { const more = new Uint8Array(out.length * 2); more.set(out); out = more; }
    if (block < 0) { block = at; out[at++] = 0; }
    out[at++] = v;
    if (++out[block] === 255) block = -1;
  };
  const put = (code: number, size: number) => { held |= code << bits; bits += size; while (bits >= 8) { byte(held & 255); held >>>= 8; bits -= 8; } };
  // The codes seen so far, in a table that finds each one from the code before and the pixel.
  const table = new Int32Array(1 << 20).fill(-1), used: number[] = [];
  let size = 9, next = 258, code = pixels[0];
  put(256, size);
  for (let i = 1; i < pixels.length; i++) {
    const p = pixels[i], key = (code << 8) | p, have = table[key];
    if (have >= 0) { code = have; continue; }
    put(code, size);
    if (next < 4096) { if (next === 1 << size) size++; table[key] = next++; used.push(key); }
    else { put(256, size); for (const k of used) table[k] = -1; used.length = 0; size = 9; next = 258; }
    code = p;
  }
  put(code, size);
  // The reader adds one more code after this one, and may already expect wider numbers.
  if (next === 1 << size && size < 12) size++;
  put(257, size);
  if (bits > 0) byte(held & 255);
  out[at++] = 0;
  return out.slice(0, at);
}
