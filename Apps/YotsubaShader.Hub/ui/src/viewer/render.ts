import { pack, type Mesh } from './mesh';
import { lightOf, meshOf, type AssetRef, type Plan, type SamplerChoice, type TextureSource } from './resolve';
import { MOVED, Moved, Movers, type Clip } from './rig';
import { identity, multiply, transpose } from './math';
import { Environment } from './environment';
import { Webcam, type Music } from './live';
import { Overlay, type ModelView } from './overlay';
import { autoValue, halton, sourceOf, valueOf, write, type FrameInfo } from './values';
import { withoutFlip, type Global, type TextureInfo } from './wgsl';

const FORMAT: GPUTextureFormat = 'rgba16float', DEPTH: GPUTextureFormat = 'depth32float';
const MAX_BUFFER = 256 * 1024 * 1024;

const BLIT = `
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var smooth_: sampler;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let c = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(c.x * 2.0 - 1.0, 1.0 - c.y * 2.0, 0.0, 1.0), c);
}
@fragment fn copy(v: V) -> @location(0) vec4f { return textureSampleLevel(image, smooth_, v.uv, 0.0); }
@fragment fn flip(v: V) -> @location(0) vec4f { return textureSampleLevel(image, smooth_, vec2f(v.uv.x, 1.0 - v.uv.y), 0.0); }
@fragment fn show(v: V) -> @location(0) vec4f { return vec4f(textureSampleLevel(image, smooth_, v.uv, 0.0).rgb, 1.0); }`;

/** Two images in one: at both sides of a line, one turning into the other, or a transparent one from how it looks over black and over white. */
const PAIR = `
@group(0) @binding(0) var a: texture_2d<f32>;
@group(0) @binding(1) var b: texture_2d<f32>;
@group(0) @binding(2) var smooth_: sampler;
@group(0) @binding(3) var<uniform> k: vec4f;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let c = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(c.x * 2.0 - 1.0, 1.0 - c.y * 2.0, 0.0, 1.0), c);
}
fn at(t: texture_2d<f32>, uv: vec2f) -> vec3f { return clamp(textureSampleLevel(t, smooth_, uv, 0.0).rgb, vec3f(0.0), vec3f(1.0)); }
@fragment fn split(v: V) -> @location(0) vec4f { return vec4f(select(at(a, v.uv), at(b, v.uv), v.uv.x >= k.x), 1.0); }
@fragment fn blend(v: V) -> @location(0) vec4f { return vec4f(mix(at(a, v.uv), at(b, v.uv), k.x), 1.0); }
@fragment fn matte(v: V) -> @location(0) vec4f {
  let x = at(a, v.uv); let w = at(b, v.uv); let d = w - x;
  let alpha = clamp(1.0 - (d.r + d.g + d.b) / 3.0, 0.0, 1.0);
  return vec4f(select(vec3f(0.0), clamp(x / max(alpha, 1e-4), vec3f(0.0), vec3f(1.0)), alpha > 0.002), alpha);
}`;

type Image = { texture: GPUTexture; width: number; height: number };
type Loader = { asset: (a: AssetRef) => Promise<Blob>; modelImage: (model: string, index: number) => Promise<Blob>; builtin: (id: string) => string };

/** The graphics device and what every preview on the page shares: images, samplers and the copy pipelines. */
export class Gpu {
  private images = new Map<string, Image | 'loading' | { error: string }>();
  private samplers = new Map<string, GPUSampler>();
  private module: GPUShaderModule;
  private copies = new Map<string, GPURenderPipeline>();
  private movers: Movers | null = null;
  private moving = new Map<string, Moved>();
  private pairs = new Map<string, { pipeline: GPURenderPipeline; info: GPUBuffer }>();
  private pairModule: GPUShaderModule | null = null;
  readonly overlay: Overlay;
  environment: Environment | null = null;
  private song: Image | null = null; private live: Image | null = null; private frameOf: OffscreenCanvas | null = null;
  /** Called when an image arrives, so a paused preview can draw again. */
  onImage: () => void = () => {};
  onError: (message: string) => void = () => {};
  lost = false;

  private constructor(readonly device: GPUDevice, private load: Loader) {
    this.module = device.createShaderModule({ code: BLIT });
    this.overlay = new Overlay(device, FORMAT, DEPTH);
    device.addEventListener('uncapturederror', (e) => this.onError((e as GPUUncapturedErrorEvent).error.message));
  }

  static async create(load: Loader, onLost: () => void): Promise<Gpu> {
    if (!('gpu' in navigator)) throw new Error('WebGPU is not available in this window.');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }) ?? await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('No graphics adapter on this computer supports WebGPU.');
    const wanted: GPUFeatureName[] = ['float32-filterable', 'bgra8unorm-storage', 'shader-f16', 'timestamp-query'];
    const device = await adapter.requestDevice({
      requiredFeatures: wanted.filter((f) => adapter.features.has(f)),
      requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize },
    });
    const gpu = new Gpu(device, load);
    void device.lost.then((e) => { gpu.lost = true; if (e.reason !== 'destroyed') onLost(); });
    return gpu;
  }

  sampler(c: SamplerChoice, comparison = false): GPUSampler {
    const key = `${c.filter}|${c.wrap}|${comparison}`;
    let s = this.samplers.get(key);
    if (!s) this.samplers.set(key, (s = this.device.createSampler({
      magFilter: c.filter, minFilter: c.filter, mipmapFilter: c.filter, addressModeU: c.wrap, addressModeV: c.wrap, addressModeW: c.wrap,
      ...(comparison ? { compare: 'less-equal' as const } : {}),
    })));
    return s;
  }

  copy(encoder: GPUCommandEncoder, from: GPUTextureView, to: GPUTextureView, format: GPUTextureFormat, mode: 'copy' | 'flip' | 'show') {
    const key = mode + format;
    let p = this.copies.get(key);
    if (!p) this.copies.set(key, (p = this.device.createRenderPipeline({
      layout: 'auto', vertex: { module: this.module, entryPoint: 'vs' }, fragment: { module: this.module, entryPoint: mode, targets: [{ format }] },
    })));
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(p);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [{ binding: 0, resource: from }, { binding: 1, resource: this.sampler({ filter: 'linear', wrap: 'clamp-to-edge' }) }] }));
    pass.draw(3);
    pass.end();
  }

  /** `a` is on the left, or before, or over black. */
  pair(encoder: GPUCommandEncoder, a: GPUTextureView, b: GPUTextureView, to: GPUTextureView, format: GPUTextureFormat, mode: 'split' | 'blend' | 'matte', k = 0) {
    const key = mode + format;
    let p = this.pairs.get(key);
    if (!p) {
      const module = (this.pairModule ??= this.device.createShaderModule({ code: PAIR }));
      this.pairs.set(key, (p = { info: this.device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), pipeline: this.device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: mode, targets: [{ format }] } }) }));
    }
    const layout = p.pipeline.getBindGroupLayout(0), sampler = this.sampler({ filter: mode === 'matte' ? 'nearest' : 'linear', wrap: 'clamp-to-edge' });
    this.device.queue.writeBuffer(p.info, 0, new Float32Array([k, 0, 0, 0]));
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(p.pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout, entries: [{ binding: 0, resource: a }, { binding: 1, resource: b }, { binding: 2, resource: sampler }, ...(mode === 'matte' ? [] : [{ binding: 3, resource: { buffer: p.info } }])] }));
    pass.draw(3); pass.end();
  }

  setEnvironment(bytes: Uint8Array | null) { const old = this.environment; this.environment = bytes && new Environment(this.device, bytes, (...a) => this.copy(...a)); old?.destroy(); }

  /** Puts one moment of the song in its texture. */
  hear(pixels: Uint8Array<ArrayBuffer>) {
    this.song ??= this.empty(512, 2);
    this.device.queue.writeTexture({ texture: this.song.texture }, pixels, { bytesPerRow: 2048 }, [512, 2]);
  }
  /** Puts what the webcam sees now in its texture. */
  look(cam: Webcam) {
    if (!cam.ready) return;
    const { videoWidth: w, videoHeight: h } = cam.video;
    if (this.live?.width !== w || this.live.height !== h) { this.live?.texture.destroy(); this.live = this.empty(w, h); }
    // Through a canvas, because not every browser takes a video directly.
    if (this.frameOf?.width !== w || this.frameOf.height !== h) this.frameOf = new OffscreenCanvas(w, h);
    this.frameOf.getContext('2d')!.drawImage(cam.video, 0, 0);
    this.device.queue.copyExternalImageToTexture({ source: this.frameOf }, { texture: this.live.texture }, [w, h]);
  }
  private empty(width: number, height: number): Image {
    return { width, height, texture: this.device.createTexture({ size: [width, height], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }) };
  }
  outside(kind: 'music' | 'camera'): Image | null { return kind === 'music' ? this.song : this.live; }

  /** The copy of an animated model that moves. */
  moved(mesh: Mesh): Moved {
    let m = this.moving.get(mesh.id);
    if (m?.mesh === mesh) return m;
    m?.destroy();
    this.moving.set(mesh.id, (m = new Moved((this.movers ??= new Movers(this.device)), mesh)));
    return m;
  }

  /** An image of the interface: loads the first time, and returns null while it is not ready. */
  image(source: TextureSource & { flip?: boolean }, mesh: Mesh | null, material: number): Image | null {
    let key: string, get: () => Promise<ImageBitmap>;
    const flip = !!source.flip, options: ImageBitmapOptions = { colorSpaceConversion: 'none', premultiplyAlpha: 'none', imageOrientation: flip ? 'flipY' : 'from-image' };
    if (source.kind === 'asset') { key = `a:${source.asset.id}`; get = async () => createImageBitmap(await this.load.asset(source.asset), options); }
    else if (source.kind === 'model') {
      const index = mesh?.materials[material]?.images[source.channel];
      if (index === undefined) return this.image({ kind: 'builtin', id: source.channel === 'Normal' ? 'flat-normal' : 'white', flip }, null, 0);
      key = `m:${mesh!.id}:${index}`; get = async () => createImageBitmap(await this.load.modelImage(mesh!.id, index), options);
    } else if (source.kind === 'builtin') { key = `b:${source.id}`; get = async () => createImageBitmap(drawn(source.id) ?? (await (await fetch(this.load.builtin(source.id))).blob()), options); }
    else return null;
    key += flip ? ':flip' : '';
    const have = this.images.get(key);
    if (have) return have !== 'loading' && 'texture' in have ? have : null;
    this.images.set(key, 'loading');
    get().then((bitmap) => this.images.set(key, this.upload(bitmap)), (e) => this.images.set(key, { error: String(e?.message ?? e) })).finally(() => this.onImage());
    return null;
  }

  imageError(source: TextureSource): string | null {
    const have = source.kind === 'asset' ? this.images.get(`a:${source.asset.id}`) ?? this.images.get(`a:${source.asset.id}:flip`) : undefined;
    return have && have !== 'loading' && 'error' in have ? have.error : null;
  }

  /** Forgets an image or the images of a model, because the file changed. */
  forget(id: string) {
    this.moving.get(id)?.destroy(); this.moving.delete(id);
    for (const [key, image] of this.images) if (key.split(':')[1] === id) { if (image !== 'loading' && 'texture' in image) image.texture.destroy(); this.images.delete(key); }
  }

  private upload(bitmap: ImageBitmap): Image {
    const max = this.device.limits.maxTextureDimension2D, { width, height } = bitmap;
    if (Math.max(width, height) > max) throw new Error(`The image is larger than ${max} pixels.`);
    const levels = 1 + Math.floor(Math.log2(Math.max(width, height)));
    const texture = this.device.createTexture({ size: [width, height], format: 'rgba8unorm', mipLevelCount: levels, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture }, [width, height]);
    const encoder = this.device.createCommandEncoder(), level = (i: number) => texture.createView({ baseMipLevel: i, mipLevelCount: 1 });
    for (let i = 1; i < levels; i++) this.copy(encoder, level(i - 1), level(i), 'rgba8unorm', 'copy');
    this.device.queue.submit([encoder.finish()]);
    return { texture, width, height };
  }
}

/** Images that are drawn here instead of loaded. */
function drawn(id: string): ImageData | null {
  const fill = (size: number, at: (x: number, y: number) => number[]) => {
    const d = new ImageData(size, size);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) d.data.set(at(x, y), (y * size + x) * 4);
    return d;
  };
  if (id === 'white') return fill(1, () => [255, 255, 255, 255]);
  if (id === 'black') return fill(1, () => [0, 0, 0, 255]);
  if (id === 'flat-normal') return fill(1, () => [128, 128, 255, 255]);
  if (id === 'noise') { let s = 1; const r = () => ((s = (s * 16807) % 2147483647) & 255); return fill(256, () => [r(), r(), r(), 255]); }
  if (id === 'grid') return fill(512, (x, y) => {
    // Red grows with u and green with v, so the direction of the coordinates can be read on the model.
    const dark = ((x >> 6) + (y >> 6)) % 2 ? 0.62 : 1, line = x % 64 < 2 || y % 64 < 2 ? 0.45 : 1, k = dark * line;
    return [(70 + (x / 512) * 185) * k, (70 + (y / 512) * 185) * k, 190 * k, 255];
  });
  return null;
}

export type Target = { texture: GPUTexture; view: GPUTextureView; width: number; height: number };
type Buffer = { buffer: GPUBuffer; signature: string; bytes: number };
type State = {
  signature: string; render?: GPURenderPipeline; wire?: () => GPURenderPipeline | null; compute?: GPUComputePipeline; slots: string[];
  uniforms: Map<string, GPUBuffer>; storages: Map<string, Buffer>; vertices?: Buffer; indices?: Buffer;
  /** What each pass drew in this frame and, for effects that accumulate, in the one before. */
  now: Target[]; last: Target[]; raw: Target[]; depth?: Target; images: Map<string, Target>;
};
export type PassProblem = { key: string; message: string };

const formatOf = (type: Plan['inputs'][number]['type']): GPUVertexFormat => {
  const n = type.kind === 'vec' ? type.n : 1, c = type.kind === 'vec' || type.kind === 'scalar' ? type.comp : 'f32';
  return `${c === 'f32' ? 'float32' : c === 'i32' ? 'sint32' : 'uint32'}${n > 1 ? `x${n}` : ''}` as GPUVertexFormat;
};

/** One moment of the scene. */
export type Frame = Omit<FrameInfo, 'width' | 'height' | 'projection' | 'mouse' | 'before' | 'jitter'> & { mouse: number[]; projection: (aspect: number) => Float32Array; pose: (mesh: Mesh) => { clip: Clip | null; time: number } };
export type Options = { show?: string | null; clear: number[]; /** Draws the environment behind. */ sky?: boolean; timer?: Timer | null; view?: ModelView; viewOf?: string };

/** The canvas of the page: shows the image of a preview, or two with a line between them. */
export class Screen {
  private context: GPUCanvasContext;
  private format = navigator.gpu.getPreferredCanvasFormat();
  private reading = false;

  constructor(readonly gpu: Gpu, readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    this.context = canvas.getContext('webgpu') as GPUCanvasContext;
    this.context.configure({ device: gpu.device, format: this.format, alphaMode: 'opaque', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  }
  show(image: Target | null, clear: number[], other: Target | null = null, line = 1) {
    const { device } = this.gpu, encoder = device.createCommandEncoder(), screen = this.context.getCurrentTexture().createView();
    if (image && other) this.gpu.pair(encoder, image.view, other.view, screen, this.format, 'split', line);
    else if (image) this.gpu.copy(encoder, image.view, screen, this.format, 'show');
    else encoder.beginRenderPass({ colorAttachments: [{ view: screen, loadOp: 'clear', storeOp: 'store', clearValue: clear }] }).end();
    device.queue.submit([encoder.finish()]);
  }
  /** The exact numbers of the pixels around one, as the shader left them. Null while the ones before are on their way. */
  async read(image: Target, x: number, y: number, radius: number): Promise<{ side: number; pixels: Float32Array } | null> {
    if (this.reading) return null;
    this.reading = true;
    const side = radius * 2 + 1, { device } = this.gpu, x0 = x - radius, y0 = y - radius;
    const left = Math.max(0, x0), top = Math.max(0, y0), w = Math.min(image.width, x0 + side) - left, h = Math.min(image.height, y0 + side) - top;
    const pixels = new Float32Array(side * side * 4).fill(-Infinity);
    try {
      if (w <= 0 || h <= 0) return { side, pixels };
      const row = Math.ceil((w * 8) / 256) * 256, buffer = device.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: image.texture, origin: [left, top] }, { buffer, bytesPerRow: row }, [w, h]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const data = new Uint16Array(buffer.getMappedRange());
      for (let j = 0; j < h; j++) for (let i = 0; i < w * 4; i++) pixels[((j + top - y0) * side + (left - x0)) * 4 + i] = half(data[(j * row) / 2 + i]);
      buffer.destroy();
      return { side, pixels };
    } finally { this.reading = false; }
  }
  dispose() { this.context.unconfigure(); }
}
/** A number of 16 bits. */
function half(v: number): number {
  const s = v & 0x8000 ? -1 : 1, e = (v >> 10) & 31, m = v & 1023;
  return e === 31 ? (m ? NaN : s * Infinity) : e === 0 ? s * m * 2 ** -24 : s * (1 + m / 1024) * 2 ** (e - 15);
}

/** How long the graphics card takes with each pass. */
export class Timer {
  private set: GPUQuerySet; private resolved: GPUBuffer; private read: GPUBuffer; private busy = false; private used: string[] = [];
  readonly times = new Map<string, number>();
  static readonly MOST = 32;
  private constructor(private device: GPUDevice) {
    this.set = device.createQuerySet({ type: 'timestamp', count: Timer.MOST * 2 });
    this.resolved = device.createBuffer({ size: Timer.MOST * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    this.read = device.createBuffer({ size: Timer.MOST * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  }
  static of(gpu: Gpu) { return gpu.device.features.has('timestamp-query') ? new Timer(gpu.device) : null; }
  start() { this.used = []; }
  /** Asks for the time of one pass; a shader can have several, and they add up. */
  writes(key: string): GPURenderPassTimestampWrites | undefined {
    if (this.busy || this.used.length >= Timer.MOST) return undefined;
    const i = this.used.push(key) - 1;
    return { querySet: this.set, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 };
  }
  end(encoder: GPUCommandEncoder) { if (!this.busy && this.used.length) { encoder.resolveQuerySet(this.set, 0, this.used.length * 2, this.resolved, 0); encoder.copyBufferToBuffer(this.resolved, 0, this.read, 0, this.used.length * 16); } }
  collect() {
    if (this.busy || !this.used.length) return;
    this.busy = true;
    const used = this.used;
    this.read.mapAsync(GPUMapMode.READ, 0, used.length * 16).then(() => {
      const t = new BigUint64Array(this.read.getMappedRange(0, used.length * 16)), sums = new Map<string, number>();
      used.forEach((key, i) => { const ms = Number(t[i * 2 + 1] - t[i * 2]) / 1e6; if (ms >= 0 && ms < 5000) sums.set(key, (sums.get(key) ?? 0) + ms); });
      for (const key of this.times.keys()) if (!sums.has(key)) this.times.delete(key);
      for (const [key, ms] of sums) { const old = this.times.get(key); this.times.set(key, old === undefined ? ms : old * 0.9 + ms * 0.1); }
      this.read.unmap();
    }).catch(() => {}).finally(() => { this.busy = false; });
  }
}

/** Draws a list of passes, one after another. */
export class Preview {
  private states = new Map<string, State>();
  private dummies = new Map<string, GPUTextureView>();
  plans: Plan[] = [];
  private building = 0;

  private debug: { image?: Target; depth?: Target } = {};

  constructor(readonly gpu: Gpu) {}

  /** Prepares the passes. The one that fails keeps what it had, so the last good image stays on screen. */
  async set(plans: Plan[]): Promise<PassProblem[]> {
    const turn = ++this.building, problems: PassProblem[] = [], built = new Map<string, State>();
    await Promise.all(plans.map(async (plan) => {
      const key = plan.item.key, old = this.states.get(key), signature = signatureOf(plan);
      if (old?.signature === signature) { built.set(key, old); return; }
      try {
        const next = await this.build(plan, signature);
        // The data survives an edit of the code: a simulation goes on from where it was.
        if (old) { next.now = old.now; next.last = old.last; next.raw = old.raw; next.depth = old.depth; next.storages = old.storages; }
        built.set(key, next);
      } catch (e) { problems.push({ key, message: e instanceof Error ? e.message : String(e) }); }
    }));
    if (turn !== this.building) return problems;
    for (const [key, state] of this.states) if (!plans.some((p) => p.item.key === key)) this.free(state);
    this.states = built;
    this.plans = plans.filter((p) => built.has(p.item.key));
    return problems;
  }

  private async build(plan: Plan, signature: string): Promise<State> {
    const { device } = this.gpu, { vertex, fragment, compute, item } = plan;
    const code = (plan.convention === 'direct3d' ? withoutFlip(item.module.code) : item.module.code) + (vertex || !fragment ? '' : screenVertex(plan));
    device.pushErrorScope('validation');
    const module = device.createShaderModule({ code });
    const info = await module.getCompilationInfo(), scope = await device.popErrorScope();
    const error = info.messages.find((m) => m.type === 'error');
    if (error) throw new Error(error.message);
    if (scope) throw new Error(scope.message);

    const layoutFor = (uses: Set<string>, visibility: GPUShaderStageFlags) => device.createPipelineLayout({
      bindGroupLayouts: [device.createBindGroupLayout({ entries: item.module.globals.filter((g) => uses.has(g.name)).map((g) => layoutEntry(g, visibility)) })],
    });
    const state: State = { signature, slots: [], uniforms: new Map(), storages: new Map(), now: [], last: [], raw: [], images: new Map() };
    if (compute)
      state.compute = await device.createComputePipelineAsync({ layout: layoutFor(compute.uses, GPUShaderStage.COMPUTE), compute: { module, entryPoint: compute.name } });
    if (fragment) {
      const uses = new Set([...(vertex?.uses ?? []), ...fragment.uses]);
      const { buffers, slots } = vertexLayout(plan);
      state.slots = slots;
      const blend: GPUBlendState | undefined = ({
        none: undefined,
        alpha: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } },
        add: { color: { srcFactor: 'src-alpha', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } },
        multiply: { color: { srcFactor: 'dst', dstFactor: 'zero' }, alpha: { srcFactor: 'one', dstFactor: 'zero' } },
      } as const)[item.settings.blend ?? 'none'];
      const topology = item.settings.topology ?? 'triangle-list';
      const layout = device.createPipelineLayout({ bindGroupLayouts: [device.createBindGroupLayout({ entries: item.module.globals.filter((g) => uses.has(g.name)).map((g) =>
        layoutEntry(g, (vertex?.uses.has(g.name) ? GPUShaderStage.VERTEX : 0) | (fragment.uses.has(g.name) ? GPUShaderStage.FRAGMENT : 0))) })] });
      state.render = await device.createRenderPipelineAsync({
        layout, vertex: { module, entryPoint: vertex?.name ?? 'ys_screen', buffers },
        fragment: { module, entryPoint: fragment.name, targets: Array.from({ length: targetsOf(plan) }, () => ({ format: FORMAT, blend })) },
        // Turning the image over also turns the winding of the triangles.
        primitive: { topology, cullMode: item.settings.cull ?? 'none', frontFace: plan.convention === 'opengl' ? 'cw' : 'ccw', ...(topology.endsWith('strip') ? { stripIndexFormat: 'uint32' as const } : {}) },
        depthStencil: { format: DEPTH, depthWriteEnabled: plan.depth, depthCompare: plan.depth ? 'less-equal' : 'always' },
      });
      // The edges go through the vertex stage of the shader, so they are where it really puts the triangles.
      let wire: GPURenderPipeline | null | undefined;
      if (vertex && plan.geometry !== 'none' && topology === 'triangle-list') state.wire = () => {
        if (wire !== undefined) return wire;
        const paint = device.createShaderModule({ code: '@fragment fn paint() -> @location(0) vec4f { return vec4f(0.25, 0.95, 1.0, 0.85); }' });
        return (wire = device.createRenderPipeline({
          layout, vertex: { module, entryPoint: vertex.name, buffers },
          fragment: { module: paint, entryPoint: 'paint', targets: Array.from({ length: targetsOf(plan) }, (_, i) => ({ format: FORMAT, writeMask: i ? 0 : GPUColorWrite.ALL, blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } })) },
          primitive: { topology: 'line-list' }, depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: plan.depth ? 'less-equal' : 'always' },
        }));
      };
    }
    return state;
  }

  private free(s: State) {
    for (const t of [...s.now, ...s.last, ...s.raw, ...s.images.values(), ...(s.depth ? [s.depth] : [])]) t.texture.destroy();
    for (const b of [...s.uniforms.values(), ...[...s.storages.values(), s.vertices, s.indices].flatMap((x) => (x ? [x.buffer] : []))]) b.destroy();
  }

  private target(old: Target | undefined, width: number, height: number, format: GPUTextureFormat, usage: number): Target {
    if (old && old.width === width && old.height === height && old.texture.format === format) return old;
    old?.texture.destroy();
    const texture = this.gpu.device.createTexture({ size: [width, height], format, usage });
    return { texture, view: texture.createView(), width, height };
  }

  private clearSkies() { for (const s of this.skies.values()) s.light.destroy(); this.skies.clear(); }

  /** The view of the frame before. */
  private seen: Float32Array | null = null;

  /** Starts again: empties the buffers and the images of the frames before. */
  reset() { this.seen = null; this.clearSkies(); for (const s of this.states.values()) { this.free(s); s.uniforms.clear(); s.storages.clear(); s.images.clear(); s.now = []; s.last = []; s.raw = []; s.depth = s.vertices = s.indices = undefined; } }

  /** Draws one moment and gives the image that is left, or null when no pass leaves one. */
  draw(frame: Frame, W: number, H: number, { show = null, clear, sky = false, timer = null, view = 'shader', viewOf }: Options): Target | null {
    const { device } = this.gpu, encoder = device.createCommandEncoder(), environment = this.gpu.environment;
    timer?.start();
    const colour = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
    const shown = this.plans, order = new Map(shown.map((p, i) => [p.item.key, i]));
    const feedback = new Set(shown.flatMap((p) => [...p.textures.values()].flatMap((t) => (t.kind === 'pass' && (order.get(t.key) ?? -1) >= order.get(p.item.key)! ? [t.key] : []))));
    type Scene = { images: Target[]; depth: Target; turned: boolean; w: number; h: number };
    let previous: { target: Target; scene?: Scene } | null = null, final: Target | null = null;
    for (const mesh of new Set(shown.flatMap((p) => (p.item.mesh?.rig ? [p.item.mesh] : [])))) { const { clip, time } = frame.pose(mesh); this.gpu.moved(mesh).pose(encoder, clip, time); }

    // A pass that smooths the edges with the frames before asks for the jitter: then the camera of every pass moves less than a pixel.
    const moves = shown.some((p) => [...p.leaves.values()].some((l) => l.some((x) => sourceOf(x, p.item.hints[x.name], p.item.settings) === 'jitter')));
    const jitter: [number, number] = moves ? [(halton(frame.frame % 16, 2) * 2) / W, (halton(frame.frame % 16, 3) * 2) / H] : [0, 0], seen = this.seen ?? frame.view;
    for (const plan of shown) {
      const s = this.states.get(plan.item.key)!, { module, settings } = plan.item;
      const [w, h] = plan.scale ? [Math.max(1, Math.round(W * plan.scale)), Math.max(1, Math.round(H * plan.scale))] : [256, 128]; // 0: the size of a color table
      const projection = frame.projection(w / h);
      if (plan.convention === 'vulkan') projection[5] *= -1;
      const before = multiply(projection, seen), shake: [number, number] = [jitter[0], plan.convention === 'vulkan' ? -jitter[1] : jitter[1]];
      projection[8] -= shake[0]; projection[9] -= shake[1];
      const info: FrameInfo = { ...frame, width: w, height: h, projection, before, jitter: shake, mouse: frame.mouse.map((m) => m * plan.scale) as FrameInfo['mouse'] };

      for (const g of module.globals) {
        if (g.kind !== 'uniform') continue;
        let buffer = s.uniforms.get(g.name);
        if (!buffer) s.uniforms.set(g.name, (buffer = device.createBuffer({ size: g.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })));
        const data = new DataView(new ArrayBuffer(g.size));
        for (const leaf of plan.leaves.get(g.name)!) {
          const source = sourceOf(leaf, plan.item.hints[leaf.name], settings);
          const light = lightOf(shown, plan, leaf);
          let v: ArrayLike<number> = source === 'manual' ? valueOf(light?.leaf ?? leaf, plan.item.hints[leaf.name], light?.plan.item.settings ?? settings, frame.time) : autoValue(source, info, plan.convention === 'opengl');
          if (source !== 'manual' && leaf.type.kind === 'mat' && plan.rowVectors) v = transpose(v);
          write(data, leaf, v);
        }
        for (const b of plan.bones) if (b.global === g.name) this.bones(data, plan, b, b.length);
        device.queue.writeBuffer(buffer, 0, data.buffer);
      }
      const storage = new Map<string, Buffer>();
      for (const b of plan.buffers) {
        storage.set(b.global.name, this.shared(encoder, shown, plan, b));
        for (const bones of plan.bones) if (bones.global === b.global.name) {
          const { buffer } = storage.get(b.global.name)!, length = Math.min(bones.length || Infinity, plan.item.mesh?.rig?.palette.length ?? 1, Math.floor((buffer.size - bones.offset) / bones.stride)), data = new DataView(new ArrayBuffer(length * bones.stride));
          this.bones(data, plan, { ...bones, offset: 0 }, length);
          device.queue.writeBuffer(buffer, bones.offset, data.buffer);
        }
      }
      for (const g of module.globals) if (g.kind === 'image')
        s.images.set(g.name, this.target(s.images.get(g.name), w, h, g.format, GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC));

      const resource = (g: Global, material: number): GPUBindingResource => {
        switch (g.kind) {
          case 'uniform': return { buffer: s.uniforms.get(g.name)! };
          case 'storage': return { buffer: storage.get(g.name)!.buffer };
          case 'image': return s.images.get(g.name)!.texture.createView({ dimension: g.view });
          case 'sampler': return this.gpu.sampler(settings.samplers[g.label] ?? { filter: 'linear', wrap: plan.geometry === 'none' || plan.geometry === 'quad' ? 'clamp-to-edge' : 'repeat' }, g.comparison);
          case 'texture': {
            const source = plan.textures.get(g.name)!;
            if (source.kind === 'previous' || source.kind === 'pass') {
              let t: Target | undefined;
              if (source.kind === 'previous') t = previous?.target;
              else {
                const from = this.states.get(source.key), later = (order.get(source.key) ?? -1) >= order.get(plan.item.key)!;
                t = from && (later ? from.last : from.now.length ? from.now : [...from.images.values()])[source.target ?? 0];
              }
              if (t && g.texture.view === 'cube' && g.texture.sample === 'float') return this.sky(encoder, source.kind === 'pass' ? source.key : 'previous', t.view, frame.time).view('cube', g.label)!;
              if (!t || g.texture.view !== '2d' || g.texture.sample !== 'float') return this.dummy(g.texture);
              if (source.flip ?? plan.convention === 'opengl') return this.flipped(encoder, s, g.name, t);
              return t.view;
            }
            if (source.kind === 'environment') return (g.texture.sample === 'float' && environment?.view(g.texture.view, g.label)) || this.dummy(g.texture);
            if (source.kind === 'music' || source.kind === 'camera') { const now = this.gpu.outside(source.kind); return now && g.texture.view === '2d' && g.texture.sample === 'float' && !g.texture.multisampled ? now.texture.createView() : this.dummy(g.texture); }
            const image = this.gpu.image(source, plan.item.mesh, material);
            return image && g.texture.sample === 'float' && !g.texture.multisampled ? this.view(image, g.texture) : this.dummy(g.texture);
          }
        }
      };
      const group = (pipeline: GPURenderPipeline | GPUComputePipeline, uses: Set<string>, material: number) => device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0), entries: module.globals.filter((g) => uses.has(g.name)).map((g) => ({ binding: g.binding, resource: resource(g, material) })),
      });

      if (s.compute && plan.compute) {
        const bind = group(s.compute, plan.compute.uses, 0), [x, y, z] = plan.compute.workgroup;
        const image = module.globals.find((g) => g.kind === 'image' && plan.compute!.uses.has(g.name));
        const longest = Math.max(1, ...plan.buffers.filter((b) => plan.compute!.uses.has(b.global.name)).map((b) => b.length));
        const size = settings.dispatch ?? (image ? [Math.ceil(w / x), Math.ceil(h / y), 1] : [Math.min(65535, Math.ceil(longest / (x * y * z))), 1, 1]);
        const pass = encoder.beginComputePass({ timestampWrites: timer?.writes(plan.item.key) });
        pass.setPipeline(s.compute); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(size[0], size[1], size[2]);
        pass.end();
      }

      if (s.render && plan.fragment) {
        const targets = targetsOf(plan), turned = plan.convention === 'opengl', uses = new Set([...(plan.vertex?.uses ?? []), ...plan.fragment.uses]);
        for (let i = 0; i < targets; i++) {
          s.now[i] = this.target(s.now[i], w, h, FORMAT, colour);
          if (turned) s.raw[i] = this.target(s.raw[i], w, h, FORMAT, colour);
        }
        s.depth = this.target(s.depth, w, h, DEPTH, GPUTextureUsage.RENDER_ATTACHMENT);
        const out = turned ? s.raw : s.now, over: boolean = plan.over && !!previous;
        if (over) this.gpu.copy(encoder, previous!.target.view, out[0].view, FORMAT, turned ? 'flip' : 'copy');
        // The objects of one scene: all the images of the pass before, and its depth if it was drawn the same way up.
        const scene: Scene | undefined = over && plan.deep ? previous!.scene : undefined, kept: number = scene ? Math.min(scene.images.length, targets) : over ? 1 : 0;
        for (let i = 1; i < kept; i++) this.gpu.copy(encoder, scene!.images[i].view, out[i].view, FORMAT, turned ? 'flip' : 'copy');
        const together: boolean = !!scene && scene.turned === turned && scene.w === w && scene.h === h, depth: Target = together ? scene!.depth : s.depth;
        const behind = !over && sky && !!environment;
        if (behind) environment.sky(encoder, out[0].view, frame.view, frame.projection(w / h) as Float32Array<ArrayBuffer>, turned);

        const mesh = plan.geometry === 'none' ? null : meshOf(plan);
        const buffers = s.slots.map((slot) => (slot === 'moved' ? this.gpu.moved(mesh!).output : (slot === 'mesh' ? this.vertices(s, plan, mesh!) : storage.get(slot)!).buffer));
        const parts = mesh?.parts.length && [...plan.textures.values()].some((t) => t.kind === 'model') ? mesh.parts : [{ start: 0, count: mesh?.indices.length ?? 0, material: 0 }];
        const binds = parts.map((p) => group(s.render!, uses, p.material));
        const from = plan.indirect && shown.find((p) => p.item.key === plan.indirect!.key), numbers = from?.buffers.find((b) => b.global.label === plan.indirect!.label);
        const indirect = from && numbers ? this.shared(encoder, shown, from, numbers) : null, needs = mesh ? 20 : 16;
        if (indirect && indirect.bytes < needs) throw new Error(`${plan.indirect!.label} needs at least ${needs / 4} numbers for an indirect draw.`);
        const pass = encoder.beginRenderPass({
          colorAttachments: Array.from({ length: targets }, (_, i) => ({ view: out[i].view, loadOp: i < kept || (behind && i === 0) ? 'load' as const : 'clear' as const, storeOp: 'store' as const, clearValue: i === 0 ? clear : [0, 0, 0, 0] })),
          depthStencilAttachment: { view: depth.view, depthClearValue: 1, depthLoadOp: together ? 'load' : 'clear', depthStoreOp: 'store' },
          timestampWrites: timer?.writes(plan.item.key),
        });
        pass.setPipeline(s.render);
        buffers.forEach((b, i) => pass.setVertexBuffer(i, b));
        if (mesh) {
          pass.setIndexBuffer(this.indices(s, mesh).buffer, 'uint32');
          if (indirect) { pass.setBindGroup(0, binds[0]); pass.drawIndexedIndirect(indirect.buffer, 0); }
          else parts.forEach((p, i) => { pass.setBindGroup(0, binds[i]); pass.drawIndexed(p.count, plan.instances, p.start); });
          const wire = view === 'wire' && viewOf === plan.item.key ? s.wire?.() : null;
          if (wire) {
            const edges = this.gpu.overlay.wire(mesh);
            // A little closer than the triangles, so their own surface does not cover them.
            pass.setViewport(0, 0, w, h, 0, 0.9998);
            pass.setPipeline(wire); pass.setIndexBuffer(edges.buffer, 'uint32'); pass.setBindGroup(0, binds[0]); pass.drawIndexed(edges.count, plan.instances);
          }
        } else {
          pass.setBindGroup(0, binds[0]);
          const fed = plan.buffers.find((b) => s.slots.includes(b.global.name));
          if (indirect) pass.drawIndirect(indirect.buffer, 0);
          else pass.draw(settings.vertices ?? fed?.length ?? plan.vertices, plan.instances);
        }
        pass.end();
        if (turned) for (let i = 0; i < targets; i++) this.gpu.copy(encoder, s.raw[i].view, s.now[i].view, FORMAT, 'flip');
        previous = { target: s.now[0], scene: { images: s.now.slice(0, targets), depth, turned, w, h } };
      } else if (plan.image) {
        const image = [...s.images.values()][0];
        s.now[0] = this.target(s.now[0], w, h, FORMAT, colour);
        this.gpu.copy(encoder, image.view, s.now[0].view, FORMAT, plan.convention === 'opengl' ? 'flip' : 'copy');
        previous = { target: s.now[0] };
      }
      if (previous && (show === null || show === plan.item.key || order.get(show) === undefined)) final = previous.target;
    }

    const looked = view === 'normals' || view === 'uv' || view === 'bones' ? shown.find((p) => p.item.key === viewOf)?.item.mesh : null;
    if (looked) {
      const image = (this.debug.image = this.target(this.debug.image, W, H, FORMAT, colour)), depth = (this.debug.depth = this.target(this.debug.depth, W, H, DEPTH, GPUTextureUsage.RENDER_ATTACHMENT));
      this.gpu.overlay.draw(encoder, image.view, depth.view, clear, view as 'normals', looked, looked.rig ? this.gpu.moved(looked) : null, frame.model, multiply(frame.projection(W / H), frame.view));
      final = image;
    }
    timer?.end(encoder);
    device.queue.submit([encoder.finish()]);
    timer?.collect();
    this.seen = frame.view;
    // What a pass drew now is what an effect that accumulates reads in the next frame.
    for (const key of feedback) { const s = this.states.get(key); if (s) [s.now, s.last] = [s.last, s.now]; }
    return final;
  }

  /** The matrices of the model in the array of the shader. Those that are left over do not move anything. */
  private bones(data: DataView, plan: Plan, b: Plan['bones'][number], length: number) {
    const mesh = plan.item.mesh, from = mesh?.rig ? this.gpu.moved(mesh).poser.palette : null, still = identity();
    const across = b.cols === b.rows ? plan.rowVectors : b.cols < b.rows;
    for (let i = 0; i < length; i++) {
      const m = from && (i + 1) * 16 <= from.length ? from.subarray(i * 16, i * 16 + 16) : still, v = across ? transpose(m) : m;
      for (let c = 0; c < b.cols; c++) for (let r = 0; r < b.rows; r++) data.setFloat32(b.offset + i * b.stride + c * 16 + r * 4, v[c * 4 + r], true);
    }
  }

  /** The buffer of a pass. It may be shared with a pass that takes it from another one: go back to the pass that made it. */
  private shared(encoder: GPUCommandEncoder, shown: Plan[], plan: Plan, b: Plan['buffers'][number]): Buffer {
    let owner = plan, own = b;
    while (own.from) {
      const up = shown.find((p) => p.item.key === own.from), other = up?.buffers.find((x) => x.global.label === b.global.label);
      if (!up || !other) break;
      owner = up; own = other;
    }
    return this.storage(encoder, this.states.get(owner.item.key)!, owner, own);
  }

  private storage(encoder: GPUCommandEncoder, s: State, plan: Plan, b: Plan['buffers'][number]): Buffer {
    const bytes = Math.max(16, Math.ceil((b.fixed ? b.global.size : b.offset + b.stride * b.length) / 16) * 16);
    if (bytes > MAX_BUFFER) throw new Error(`${b.global.label} needs ${Math.round(bytes / 1048576)} MB. Use fewer elements.`);
    const mesh = b.fill === 'mesh' ? plan.item.mesh : null, signature = `${bytes}|${b.fill}|${mesh?.id}`, old = s.storages.get(b.global.name);
    // What a compute shader changes is only filled once; the rest follows the animation.
    const follow = (made: Buffer) => { if (mesh?.rig && !b.global.writable) this.gpu.moved(mesh).copyInto(encoder, made.buffer, b.offset, b.stride, membersOf(b)); return made; };
    if (old?.signature === signature) return follow(old);
    old?.buffer.destroy();
    const { device } = this.gpu;
    const buffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    if (b.fill === 'random') {
      const v = new Float32Array(bytes / 4);
      for (let i = 0; i < v.length; i++) v[i] = Math.random();
      device.queue.writeBuffer(buffer, 0, v);
    } else if (mesh) device.queue.writeBuffer(buffer, b.offset, meshInto(mesh, b), 0, Math.min(bytes - b.offset, mesh.vertices * b.stride));
    const made = { buffer, signature, bytes };
    s.storages.set(b.global.name, made);
    return follow(made);
  }

  private vertices(s: State, plan: Plan, mesh: Mesh): Buffer {
    const inputs = split(plan).own, signature = `${mesh.id}|${inputs.map((i) => i.source + JSON.stringify(i.type)).join()}`;
    if (s.vertices?.signature === signature) return s.vertices;
    s.vertices?.buffer.destroy();
    const { data } = pack(mesh, inputs);
    const buffer = this.gpu.device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    this.gpu.device.queue.writeBuffer(buffer, 0, data);
    return (s.vertices = { buffer, signature, bytes: data.byteLength });
  }

  private indices(s: State, mesh: Mesh): Buffer {
    if (s.indices?.signature === mesh.id) return s.indices;
    s.indices?.buffer.destroy();
    const buffer = this.gpu.device.createBuffer({ size: mesh.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    this.gpu.device.queue.writeBuffer(buffer, 0, mesh.indices as Uint32Array<ArrayBuffer>);
    return (s.indices = { buffer, signature: mesh.id, bytes: mesh.indices.byteLength });
  }

  private skies = new Map<string, { light: Environment; time: number; drawn: GPUCommandEncoder | null }>();
  /** The image of a pass, seen as a map of the whole sky, made into the light that arrives from each side. */
  private sky(encoder: GPUCommandEncoder, key: string, image: GPUTextureView, time: number): Environment {
    let s = this.skies.get(key);
    if (!s) this.skies.set(key, (s = { light: new Environment(this.gpu.device, null, (...a) => this.gpu.copy(...a)), time: -1, drawn: null }));
    if (s.drawn !== encoder) { s.light.follow(encoder, image, s.time === time); s.drawn = encoder; s.time = time; }
    return s.light;
  }

  private flipped(encoder: GPUCommandEncoder, s: State, name: string, t: Target): GPUTextureView {
    const key = 'flip:' + name, own = this.target(s.images.get(key), t.width, t.height, FORMAT, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
    s.images.set(key, own);
    this.gpu.copy(encoder, t.view, own.view, FORMAT, 'flip');
    return own.view;
  }

  /** An image seen as the kind of texture the shader declares: the six sides of a cube, one layer, one slice. */
  private view(image: Image, info: TextureInfo): GPUTextureView {
    if (info.view === '2d') return image.texture.createView();
    if (info.view === '2d-array') return image.texture.createView({ dimension: '2d-array' });
    if (info.view !== 'cube' && info.view !== '3d') return this.dummy(info);
    const key = `${info.view}:${image.texture.label ||= String(Math.random())}`;
    let v = this.dummies.get(key);
    if (!v) {
      const cube = info.view === 'cube', size = cube ? Math.min(image.width, image.height) : 0, layers = cube ? 6 : 1;
      const w = cube ? size : image.width, h = cube ? size : image.height;
      const texture = this.gpu.device.createTexture({ size: [w, h, layers], dimension: cube ? '2d' : '3d', format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      const encoder = this.gpu.device.createCommandEncoder();
      for (let i = 0; i < layers; i++) encoder.copyTextureToTexture({ texture: image.texture }, { texture, origin: [0, 0, i] }, [w, h, 1]);
      this.gpu.device.queue.submit([encoder.finish()]);
      this.dummies.set(key, (v = texture.createView({ dimension: info.view })));
    }
    return v;
  }

  /** One pixel, for what has no image yet. */
  private dummy(info: TextureInfo): GPUTextureView {
    const key = JSON.stringify(info);
    let v = this.dummies.get(key);
    if (!v) {
      const layers = info.view.startsWith('cube') ? 6 : 1, format: GPUTextureFormat = info.sample === 'depth' ? DEPTH : info.sample === 'sint' ? 'rgba8sint' : info.sample === 'uint' ? 'rgba8uint' : 'rgba8unorm';
      const texture = this.gpu.device.createTexture({ size: info.view === '1d' ? [1] : [1, 1, layers], dimension: info.view === '3d' ? '3d' : info.view === '1d' ? '1d' : '2d', format, sampleCount: info.multisampled ? 4 : 1, usage: GPUTextureUsage.TEXTURE_BINDING | (info.view === '3d' || info.view === '1d' ? 0 : GPUTextureUsage.RENDER_ATTACHMENT) });
      this.dummies.set(key, (v = texture.createView({ dimension: info.view })));
    }
    return v;
  }

  dispose() { this.building++; this.clearSkies(); for (const s of this.states.values()) this.free(s); this.states.clear(); this.plans = []; this.debug.image?.texture.destroy(); this.debug.depth?.texture.destroy(); this.debug = {}; }
}

const targetsOf = (p: Plan) => Math.max(1, ...(p.fragment?.outputs ?? []).flatMap((o) => (o.location === undefined ? [] : [o.location + 1])));

function signatureOf(p: Plan): string {
  const s = p.item.settings, { buffers, slots } = vertexLayout(p);
  return JSON.stringify([p.item.module.code, p.convention, p.depth, s.cull, s.blend, s.topology, buffers, slots]);
}

/** The inputs that come from the model: those that its animation moves and the rest. */
function split(plan: Plan) {
  const all = plan.inputs.filter((i) => !i.source.startsWith('@')), moves = plan.geometry !== 'none' && !!meshOf(plan)?.rig;
  const moved = all.filter((i) => moves && i.source in MOVED && (i.type.kind === 'vec' || i.type.kind === 'scalar') && i.type.comp === 'f32');
  return { moved, own: all.filter((i) => !moved.includes(i)) };
}

/** One buffer with the vertices that an animation moves, one with everything else that comes from the model, plus one per storage buffer that feeds the vertex shader. */
function vertexLayout(plan: Plan): { buffers: GPUVertexBufferLayout[]; slots: string[] } {
  const buffers: GPUVertexBufferLayout[] = [], slots: string[] = [], { own, moved } = split(plan);
  if (moved.length) {
    buffers.push({ arrayStride: 64, attributes: moved.map((i) => ({ shaderLocation: i.param.location!, offset: MOVED[i.source], format: formatOf(i.type) })) }); slots.push('moved');
  }
  if (own.length > 0 && plan.geometry !== 'none') {
    let stride = 0;
    const attributes = own.map((i) => { const offset = stride; stride += (i.type.kind === 'vec' ? i.type.n : 1) * 4; return { shaderLocation: i.param.location!, offset, format: formatOf(i.type) }; });
    buffers.push({ arrayStride: stride, attributes }); slots.push('mesh');
  }
  for (const b of plan.buffers) {
    const fed = plan.inputs.filter((i) => i.source.startsWith(`@${b.global.name}.`));
    const of = b.global.type.kind === 'array' ? b.global.type.of : b.global.type.kind === 'struct' && b.global.type.members.at(-1)!.type.kind === 'array' ? (b.global.type.members.at(-1)!.type as { of: typeof b.global.type }).of : null;
    if (fed.length === 0 || of?.kind !== 'struct') continue;
    const attributes = fed.flatMap((i) => { const m = of.members.find((x) => x.name === i.source.split('.')[1]); return m ? [{ shaderLocation: i.param.location!, offset: b.offset + m.offset, format: formatOf(i.type) }] : []; });
    buffers.push({ arrayStride: b.stride, attributes }); slots.push(b.global.name);
  }
  return { buffers, slots };
}

function layoutEntry(g: Global, visibility: GPUShaderStageFlags): GPUBindGroupLayoutEntry {
  const base = { binding: g.binding, visibility };
  switch (g.kind) {
    case 'uniform': return { ...base, buffer: { type: 'uniform' } };
    case 'storage': return { ...base, buffer: { type: g.writable ? 'storage' : 'read-only-storage' } };
    case 'sampler': return { ...base, sampler: { type: g.comparison ? 'comparison' : 'filtering' } };
    case 'image': return { ...base, storageTexture: { format: g.format, access: g.access, viewDimension: g.view } };
    case 'texture': return { ...base, texture: { sampleType: g.texture.multisampled && g.texture.sample === 'float' ? 'unfilterable-float' : g.texture.sample, viewDimension: g.texture.view, multisampled: g.texture.multisampled } };
  }
}

/** For a shader that only has a fragment stage: a triangle that covers the image, with texture coordinates and white. */
function screenVertex(plan: Plan): string {
  const inputs = plan.fragment!.params.filter((p) => p.location !== undefined);
  const value = (t: string) => ({ 'vec2<f32>': "vec2f(c.x, c.y)", 'vec4<f32>': 'vec4f(1.0)', 'vec3<f32>': 'vec3f(0.0, 0.0, 1.0)', f32: '1.0' })[t] ?? `${t}()`;
  return `
struct YsScreen { @builtin(position) p: vec4<f32>, ${inputs.map((i) => `@location(${i.location}) ${/f32/.test(i.type) ? '' : '@interpolate(flat) '}v${i.location}: ${i.type}`).join(', ')} }
@vertex fn ys_screen(@builtin(vertex_index) i: u32) -> YsScreen {
  let c = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return YsScreen(${['vec4<f32>(c.x * 2.0 - 1.0, 1.0 - c.y * 2.0, 0.0, 1.0)', ...inputs.map((i) => value(i.type))].join(', ')});
}`;
}

/** The members of a storage buffer that hold something of the model, by their name. */
function membersOf(b: Plan['buffers'][number]) {
  const t = b.global.type;
  const of = t.kind === 'array' ? t.of : t.kind === 'struct' ? (t.members.at(-1)!.type as { of?: typeof t }).of : undefined;
  if (of?.kind !== 'struct') return [];
  return of.members.flatMap((m) => {
    if (m.type.kind !== 'vec' && m.type.kind !== 'scalar') return [];
    const size = m.type.kind === 'vec' ? m.type.n : 1, name = m.name.toLowerCase();
    const source = /pos|vert/.test(name) ? 'POSITION' : /norm/.test(name) ? 'NORMAL' : /tan/.test(name) ? 'TANGENT' : /uv|tex|coord/.test(name) ? 'TEXCOORD_0' : /col/.test(name) ? 'COLOR_0' : '=0';
    return [{ source, type: m.type, offset: m.offset, size }];
  });
}

/** The model in the layout of a storage buffer. */
function meshInto(mesh: Mesh, b: Plan['buffers'][number]): ArrayBuffer {
  const out = new ArrayBuffer(mesh.vertices * b.stride), f = new Float32Array(out);
  for (const m of membersOf(b)) {
    const from = new Float32Array(pack(mesh, [m]).data);
    for (let i = 0; i < mesh.vertices; i++) for (let k = 0; k < m.size; k++) f[(i * b.stride + m.offset) / 4 + k] = from[i * m.size + k];
  }
  return out;
}
