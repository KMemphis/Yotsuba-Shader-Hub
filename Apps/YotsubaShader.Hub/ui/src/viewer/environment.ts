// HDRI environments: reads Radiance .hdr files and makes what shaders ask for, a cube that gets blurrier in each mip
// level (reflections), one with the light that arrives from each side (diffuse) and the flat image.
import { invert, multiply, type Mat4 } from './math';

/** RGB with a shared exponent, which the graphics card filters by itself. */
export function readHdr(bytes: Uint8Array): { width: number; height: number; data: Uint32Array<ArrayBuffer> } {
  let at = 0;
  const line = () => { let s = ''; while (at < bytes.length && bytes[at] !== 10) s += String.fromCharCode(bytes[at++]); at++; return s; };
  if (!/^#\?/.test(line())) throw new Error('This is not an .hdr image.');
  for (;;) {
    const l = line();
    if (/^FORMAT=/.test(l) && !/rgbe/.test(l)) throw new Error('Only .hdr images in RGBE format can be read.');
    if (l === '' || at >= bytes.length) break;
  }
  const size = line().match(/^-Y (\d+) \+X (\d+)/);
  if (!size) throw new Error('The size of the .hdr image could not be read.');
  const height = +size[1], width = +size[2], data = new Uint32Array(width * height), row = new Uint8Array(width * 4);
  if (width * height > 8192 * 8192) throw new Error('The .hdr image is too large.');
  const short = () => { throw new Error('The .hdr image is not complete.'); };
  for (let y = 0; y < height; y++) {
    if (at + 4 > bytes.length) short();
    if (width >= 8 && width < 32768 && bytes[at] === 2 && bytes[at + 1] === 2 && bytes[at + 2] < 128) {
      at += 4;
      for (let c = 0; c < 4; c++) for (let x = 0; x < width;) {
        if (at >= bytes.length) short();
        const n = bytes[at++];
        if (n > 128) { const v = bytes[at++]; for (let i = 0; i < n - 128 && x < width; i++) row[x++ * 4 + c] = v; }
        else for (let i = 0; i < n && x < width; i++) row[x++ * 4 + c] = bytes[at++];
        if (n === 0) short();
      }
    } else { if (at + width * 4 > bytes.length) short(); row.set(bytes.subarray(at, at + width * 4)); at += width * 4; }
    for (let x = 0; x < width; x++) {
      let r = row[x * 4] * 2, g = row[x * 4 + 1] * 2, b = row[x * 4 + 2] * 2, e = row[x * 4 + 3] - 113;
      if (row[x * 4 + 3] === 0) continue;
      if (e < 0) { r >>= -e; g >>= -e; b >>= -e; e = 0; } else if (e > 31) { r = g = b = 511; e = 31; }
      data[y * width + x] = (r | (g << 9) | (b << 18) | (e << 27)) >>> 0;
    }
  }
  return { width, height, data };
}

const SIZE = 256, LEVELS = 7, SOFT = 32, FORMAT: GPUTextureFormat = 'rgba16float';
const CODE = `
struct Info { turn: f32, power: f32, face: f32, rough: f32, inverse: mat4x4f }
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var smooth_: sampler;
@group(0) @binding(2) var<uniform> info: Info;
const PI = 3.14159265;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let c = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(c.x * 2.0 - 1.0, 1.0 - c.y * 2.0, 0.0, 1.0), c);
}
fn flat_of(d: vec3f) -> vec2f { return vec2f(atan2(d.z, d.x) / (2.0 * PI) + 0.5, acos(clamp(d.y, -1.0, 1.0)) / PI); }
fn at(d: vec3f, level: f32) -> vec3f { return min(textureSampleLevel(image, smooth_, flat_of(d) + vec2f(info.turn, 0.0), level).rgb * info.power, vec3f(60000.0)); }
@fragment fn turned(v: V) -> @location(0) vec4f { return vec4f(min(textureSampleLevel(image, smooth_, v.uv + vec2f(info.turn, 0.0), 0.0).rgb * info.power, vec3f(60000.0)), 1.0); }
fn side(uv: vec2f) -> vec3f {
  let a = uv.x * 2.0 - 1.0; let b = uv.y * 2.0 - 1.0;
  switch i32(info.face) {
    case 0: { return normalize(vec3f(1.0, -b, -a)); } case 1: { return normalize(vec3f(-1.0, -b, a)); }
    case 2: { return normalize(vec3f(a, 1.0, b)); } case 3: { return normalize(vec3f(a, -1.0, -b)); }
    case 4: { return normalize(vec3f(a, -b, 1.0)); } default: { return normalize(vec3f(-a, -b, -1.0)); }
  }
}
fn spread(i: u32, n: u32) -> vec2f { return vec2f(f32(i) / f32(n), f32(reverseBits(i)) * 2.3283064e-10); }
fn around(n: vec3f, l: vec3f) -> vec3f {
  let up = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(n.z) > 0.999);
  let x = normalize(cross(up, n));
  return normalize(x * l.x + cross(n, x) * l.y + n * l.z);
}
fn level_for(chance: f32, n: f32) -> f32 {
  let size = vec2f(textureDimensions(image));
  return max(0.0, 0.5 * log2((1.0 / (n * chance + 1e-4)) / (4.0 * PI / (size.x * size.y))) + 1.0);
}
@fragment fn shine(v: V) -> @location(0) vec4f {
  let n = side(v.uv);
  if (info.rough == 0.0) { return vec4f(at(n, max(0.0, log2(f32(textureDimensions(image).x) / 1024.0))), 1.0); }
  let a = info.rough * info.rough; var sum = vec4f(0.0);
  for (var i = 0u; i < 96u; i++) {
    let r = spread(i, 96u); let c = sqrt((1.0 - r.y) / (1.0 + (a * a - 1.0) * r.y)); let s = sqrt(1.0 - c * c); let f = 2.0 * PI * r.x;
    let h = around(n, vec3f(cos(f) * s, sin(f) * s, c)); let l = 2.0 * dot(n, h) * h - n; let k = dot(n, l);
    if (k > 0.0) { let q = c * c * (a * a - 1.0) + 1.0; sum += vec4f(at(l, level_for(a * a / (PI * q * q) / 4.0, 96.0)) * k, k); }
  }
  return vec4f(sum.rgb / max(sum.w, 1e-4), 1.0);
}
@fragment fn soft(v: V) -> @location(0) vec4f {
  let n = side(v.uv); var sum = vec3f(0.0);
  for (var i = 0u; i < 256u; i++) {
    let r = spread(i, 256u); let c = sqrt(1.0 - r.y); let s = sqrt(r.y); let f = 2.0 * PI * r.x;
    sum += at(around(n, vec3f(cos(f) * s, sin(f) * s, c)), level_for(c / PI, 256.0) + 1.0);
  }
  return vec4f(sum / 256.0, 1.0);
}
// The background is seen as a photograph: bright parts are compressed and the result is ready for the screen.
@fragment fn sky(v: V) -> @location(0) vec4f {
  let p = vec2f(v.uv.x * 2.0 - 1.0, 1.0 - v.uv.y * 2.0) * vec2f(1.0, info.face);
  let far = info.inverse * vec4f(p, 1.0, 1.0); let near = info.inverse * vec4f(p, 0.0, 1.0);
  let d = normalize(far.xyz / far.w - near.xyz / near.w);
  let c = textureSampleLevel(image, smooth_, flat_of(d), 0.0).rgb;
  let t = clamp((c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
  return vec4f(pow(t, vec3f(1.0 / 2.2)), 1.0);
}`;

export class Environment {
  readonly flat: GPUTexture; private cube: GPUTexture; private diffuse: GPUTexture;
  private source: GPUTexture;
  private pipelines = new Map<string, GPURenderPipeline>();
  private module: GPUShaderModule; private sampler: GPUSampler; private skyInfo: GPUBuffer[];
  private baked = '';
  private faces: GPUBuffer[] = []; private back: [GPUTexture, GPUTexture] | null = null; private step = -1;

  constructor(private device: GPUDevice, bytes: Uint8Array | null, private copy: (encoder: GPUCommandEncoder, from: GPUTextureView, to: GPUTextureView, format: GPUTextureFormat, mode: 'copy') => void) {
    const { width, height, data } = bytes ? readHdr(bytes) : { width: 1024, height: 512, data: null }, max = device.limits.maxTextureDimension2D;
    if (Math.max(width, height) > max) throw new Error(`The .hdr image is larger than ${max} pixels.`);
    const w = Math.min(width, 4096), h = Math.max(1, Math.round((height * w) / width)), usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
    const make = (size: number[], levels: number) => device.createTexture({ size, format: FORMAT, mipLevelCount: levels, usage });
    const all = 1 + Math.floor(Math.log2(Math.max(w, h)));
    this.source = make([w, h], all); this.flat = make([w, h], all); this.cube = make([SIZE, SIZE, 6], LEVELS); this.diffuse = make([SOFT, SOFT, 6], 1);
    this.module = device.createShaderModule({ code: CODE });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'clamp-to-edge' });
    this.skyInfo = [0, 1].map(() => device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
    if (!data) return;
    const raw = device.createTexture({ size: [width, height], format: 'rgb9e5ufloat', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: raw }, data, { bytesPerRow: width * 4 }, [width, height]);
    const encoder = device.createCommandEncoder();
    copy(encoder, raw.createView(), level(this.source, 0), FORMAT, 'copy');
    this.mips(encoder, this.source);
    device.queue.submit([encoder.finish()]);
    raw.destroy();
  }

  private mips(encoder: GPUCommandEncoder, t: GPUTexture) { for (let i = 1; i < t.mipLevelCount; i++) this.copy(encoder, level(t, i - 1), level(t, i), FORMAT, 'copy'); }

  private paint(encoder: GPUCommandEncoder, entry: string, from: GPUTexture, to: GPUTextureView, info: GPUBuffer) {
    let p = this.pipelines.get(entry);
    if (!p) this.pipelines.set(entry, (p = this.device.createRenderPipeline({ layout: 'auto', vertex: { module: this.module, entryPoint: 'vs' }, fragment: { module: this.module, entryPoint: entry, targets: [{ format: FORMAT }] } })));
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(p);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [{ binding: 0, resource: from.createView() }, { binding: 1, resource: this.sampler }, { binding: 2, resource: { buffer: info } }] }));
    pass.draw(3); pass.end();
  }

  /** Turns the environment (in turns, from 0 to 1) and changes how much light it gives. */
  bake(turn: number, power: number) {
    const key = `${turn}|${power}`;
    if (key === this.baked) return;
    this.baked = key;
    const encoder = this.device.createCommandEncoder(), used: GPUBuffer[] = [];
    const info = (face: number, rough: number) => {
      const b = this.device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(b, 0, new Float32Array([turn, power, face, rough])); used.push(b);
      return b;
    };
    this.paint(encoder, 'turned', this.source, level(this.flat, 0), info(0, 0));
    this.mips(encoder, this.flat);
    for (let f = 0; f < 6; f++) {
      const face = (t: GPUTexture, mip: number) => t.createView({ dimension: '2d', baseArrayLayer: f, arrayLayerCount: 1, baseMipLevel: mip, mipLevelCount: 1 });
      for (let m = 0; m < LEVELS; m++) this.paint(encoder, 'shine', this.source, face(this.cube, m), info(f, m / (LEVELS - 1)));
      this.paint(encoder, 'soft', this.source, face(this.diffuse, 0), info(f, 0));
    }
    this.device.queue.submit([encoder.finish()]);
    for (const b of used) b.destroy();
  }

  /**
   * Makes the cubes from an image drawn by a pass, the whole sky seen as a map. One side in each frame, and the six are
   * changed together: a sky moves slowly and this way it costs little. The first time, and with the time stopped (`whole`), all of them are made at once.
   */
  follow(encoder: GPUCommandEncoder, image: GPUTextureView, whole = false) {
    if (!this.faces.length) for (let f = 0; f < 6; f++) for (let m = 0; m < LEVELS; m++) {
      const b = this.device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(b, 0, new Float32Array([0, 1, f, m / (LEVELS - 1)])); this.faces.push(b);
    }
    const first = whole || this.step < 0;
    if (first || this.step === 0) { this.copy(encoder, image, level(this.source, 0), FORMAT, 'copy'); this.mips(encoder, this.source); }
    this.back ??= [this.cube, this.diffuse].map((t) => this.device.createTexture({ size: [t.width, t.height, 6], format: FORMAT, mipLevelCount: t.mipLevelCount, usage: t.usage })) as [GPUTexture, GPUTexture];
    const [cube, diffuse] = first ? [this.cube, this.diffuse] : this.back;
    for (const f of first ? [0, 1, 2, 3, 4, 5] : [this.step]) {
      const face = (t: GPUTexture, mip: number) => t.createView({ dimension: '2d', baseArrayLayer: f, arrayLayerCount: 1, baseMipLevel: mip, mipLevelCount: 1 });
      for (let m = 0; m < LEVELS; m++) this.paint(encoder, 'shine', this.source, face(cube, m), this.faces[f * LEVELS + m]);
      this.paint(encoder, 'soft', this.source, face(diffuse, 0), this.faces[f * LEVELS]);
    }
    if (!first && this.step === 5) { this.back = [this.cube, this.diffuse]; this.cube = cube; this.diffuse = diffuse; }
    this.step = first ? 0 : (this.step + 1) % 6;
  }

  /** `upsideDown` for a shader of OpenGL, whose image is turned over at the end. */
  sky(encoder: GPUCommandEncoder, to: GPUTextureView, view: Mat4, projection: Mat4, upsideDown: boolean) {
    const own = this.skyInfo[+upsideDown];
    this.device.queue.writeBuffer(own, 0, new Float32Array([0, 1, upsideDown ? -1 : 1, 0, ...invert(multiply(projection, view))]));
    this.paint(encoder, 'sky', this.flat, to, own);
  }

  view(kind: GPUTextureViewDimension, name: string): GPUTextureView | null {
    if (kind === '2d') return this.flat.createView();
    if (kind === 'cube') return (/irradian|diffuse|ambient/i.test(name) ? this.diffuse : this.cube).createView({ dimension: 'cube' });
    return null;
  }
  destroy() { for (const t of [this.source, this.flat, this.cube, this.diffuse, ...(this.back ?? [])]) t.destroy(); for (const b of [...this.skyInfo, ...this.faces]) b.destroy(); }
}
const level = (t: GPUTexture, i: number) => t.createView({ dimension: '2d', baseMipLevel: i, mipLevelCount: 1, baseArrayLayer: 0, arrayLayerCount: 1 });
