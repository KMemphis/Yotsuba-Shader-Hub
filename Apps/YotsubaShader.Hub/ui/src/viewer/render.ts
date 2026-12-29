import { pack, type Mesh } from './mesh';
import type { AssetRef, Plan, SamplerChoice, TextureSource } from './resolve';
import { transpose } from './math';
import { autoValue, defaultValue, sourceOf, write, type FrameInfo } from './values';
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

type Image = { texture: GPUTexture; width: number; height: number };
type Loader = { asset: (a: AssetRef) => Promise<Blob>; modelImage: (model: string, index: number) => Promise<Blob>; builtin: (id: string) => string };

/** The graphics device and what every preview on the page shares: images, samplers and the copy pipelines. */
export class Gpu {
  private images = new Map<string, Image | 'loading' | { error: string }>();
  private samplers = new Map<string, GPUSampler>();
  private module: GPUShaderModule;
  private copies = new Map<string, GPURenderPipeline>();
  /** Called when an image arrives, so a paused preview can draw again. */
  onImage: () => void = () => {};
  onError: (message: string) => void = () => {};
  lost = false;

  private constructor(readonly device: GPUDevice, private load: Loader) {
    this.module = device.createShaderModule({ code: BLIT });
    device.addEventListener('uncapturederror', (e) => this.onError((e as GPUUncapturedErrorEvent).error.message));
  }

  static async create(load: Loader, onLost: () => void): Promise<Gpu> {
    if (!('gpu' in navigator)) throw new Error('WebGPU is not available in this window.');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }) ?? await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('No graphics adapter on this computer supports WebGPU.');
    const wanted: GPUFeatureName[] = ['float32-filterable', 'bgra8unorm-storage', 'shader-f16'];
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

type Target = { texture: GPUTexture; view: GPUTextureView; width: number; height: number };
type Buffer = { buffer: GPUBuffer; signature: string; bytes: number };
type State = {
  signature: string; render?: GPURenderPipeline; compute?: GPUComputePipeline; slots: string[];
  uniforms: Map<string, GPUBuffer>; storages: Map<string, Buffer>; vertices?: Buffer; indices?: Buffer;
  /** What each pass drew in this frame and, for effects that accumulate, in the one before. */
  now: Target[]; last: Target[]; raw: Target[]; depth?: Target; images: Map<string, Target>;
};
export type PassProblem = { key: string; message: string };

const formatOf = (type: Plan['inputs'][number]['type']): GPUVertexFormat => {
  const n = type.kind === 'vec' ? type.n : 1, c = type.kind === 'vec' || type.kind === 'scalar' ? type.comp : 'f32';
  return `${c === 'f32' ? 'float32' : c === 'i32' ? 'sint32' : 'uint32'}${n > 1 ? `x${n}` : ''}` as GPUVertexFormat;
};

/** Draws a list of passes, one after another, on a canvas. */
export class Preview {
  private context: GPUCanvasContext;
  private format = navigator.gpu.getPreferredCanvasFormat();
  private states = new Map<string, State>();
  private dummies = new Map<string, GPUTextureView>();
  plans: Plan[] = [];
  private building = 0;

  constructor(readonly gpu: Gpu, readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    this.context = canvas.getContext('webgpu') as GPUCanvasContext;
    this.context.configure({ device: gpu.device, format: this.format, alphaMode: 'opaque', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  }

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
      state.render = await device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [device.createBindGroupLayout({ entries: item.module.globals.filter((g) => uses.has(g.name)).map((g) =>
          layoutEntry(g, (vertex?.uses.has(g.name) ? GPUShaderStage.VERTEX : 0) | (fragment.uses.has(g.name) ? GPUShaderStage.FRAGMENT : 0))) })] }),
        vertex: { module, entryPoint: vertex?.name ?? 'ys_screen', buffers },
        fragment: { module, entryPoint: fragment.name, targets: Array.from({ length: targetsOf(plan) }, () => ({ format: FORMAT, blend })) },
        // Turning the image over also turns the winding of the triangles.
        primitive: { topology, cullMode: item.settings.cull ?? 'none', frontFace: plan.convention === 'opengl' ? 'cw' : 'ccw', ...(topology.endsWith('strip') ? { stripIndexFormat: 'uint32' as const } : {}) },
        depthStencil: { format: DEPTH, depthWriteEnabled: plan.depth, depthCompare: plan.depth ? 'less-equal' : 'always' },
      });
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

  /** Starts again: empties the buffers and the images of the frames before. */
  reset() { for (const s of this.states.values()) { this.free(s); s.uniforms.clear(); s.storages.clear(); s.images.clear(); s.now = []; s.last = []; s.raw = []; s.depth = s.vertices = s.indices = undefined; } }

  draw(frame: Omit<FrameInfo, 'width' | 'height' | 'projection' | 'mouse'> & { mouse: number[]; projection: (aspect: number) => Float32Array }, show: string | null, clear: number[]) {
    const { device } = this.gpu, encoder = device.createCommandEncoder(), W = this.canvas.width, H = this.canvas.height;
    const colour = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
    const shown = this.plans, order = new Map(shown.map((p, i) => [p.item.key, i]));
    const feedback = new Set(shown.flatMap((p) => [...p.textures.values()].flatMap((t) => (t.kind === 'pass' && (order.get(t.key) ?? -1) >= order.get(p.item.key)! ? [t.key] : []))));
    let previous: { target: Target } | null = null, final: Target | null = null;

    for (const plan of shown) {
      const s = this.states.get(plan.item.key)!, { module, settings } = plan.item;
      const w = Math.max(1, Math.round(W * plan.scale)), h = Math.max(1, Math.round(H * plan.scale));
      const projection = frame.projection(w / h);
      if (plan.convention === 'vulkan') projection[5] *= -1;
      const info: FrameInfo = { ...frame, width: w, height: h, projection, mouse: frame.mouse.map((m) => m * plan.scale) as FrameInfo['mouse'] };

      for (const g of module.globals) {
        if (g.kind !== 'uniform') continue;
        let buffer = s.uniforms.get(g.name);
        if (!buffer) s.uniforms.set(g.name, (buffer = device.createBuffer({ size: g.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })));
        const data = new DataView(new ArrayBuffer(g.size));
        for (const leaf of plan.leaves.get(g.name)!) {
          const source = sourceOf(leaf, plan.item.hints[leaf.name], settings);
          let v: ArrayLike<number> = source === 'manual' ? settings.values[leaf.path] ?? defaultValue(leaf, plan.item.hints[leaf.name]) : autoValue(source, info, plan.convention === 'opengl');
          if (source !== 'manual' && leaf.type.kind === 'mat' && plan.rowVectors) v = transpose(v);
          write(data, leaf, v);
        }
        device.queue.writeBuffer(buffer, 0, data.buffer);
      }
      const storage = new Map<string, Buffer>();
      for (const b of plan.buffers) {
        const owner = b.from && shown.find((p) => p.item.key === b.from);
        const other = owner ? owner.buffers.find((x) => x.global.label === b.global.label) : undefined;
        storage.set(b.global.name, owner && other ? this.storage(this.states.get(owner.item.key)!, owner, other) : this.storage(s, plan, b));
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
              if (!t || g.texture.view !== '2d' || g.texture.sample !== 'float') return this.dummy(g.texture);
              if (source.flip ?? plan.convention === 'opengl') return this.flipped(encoder, s, g.name, t);
              return t.view;
            }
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
        const pass = encoder.beginComputePass();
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
        const out = turned ? s.raw : s.now, over = plan.over && previous;
        if (over) this.gpu.copy(encoder, previous!.target.view, out[0].view, FORMAT, turned ? 'flip' : 'copy');

        const mesh = plan.geometry === 'none' ? null : plan.item.mesh;
        const buffers = s.slots.map((slot) => (slot === 'mesh' ? this.vertices(s, plan, mesh!) : storage.get(slot)!).buffer);
        const parts = mesh?.parts.length && [...plan.textures.values()].some((t) => t.kind === 'model') ? mesh.parts : [{ start: 0, count: mesh?.indices.length ?? 0, material: 0 }];
        const binds = parts.map((p) => group(s.render!, uses, p.material));
        const pass = encoder.beginRenderPass({
          colorAttachments: Array.from({ length: targets }, (_, i) => ({ view: out[i].view, loadOp: over && i === 0 ? 'load' as const : 'clear' as const, storeOp: 'store' as const, clearValue: i === 0 ? clear : [0, 0, 0, 0] })),
          depthStencilAttachment: { view: s.depth.view, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
        });
        pass.setPipeline(s.render);
        buffers.forEach((b, i) => pass.setVertexBuffer(i, b));
        if (mesh) {
          pass.setIndexBuffer(this.indices(s, mesh).buffer, 'uint32');
          parts.forEach((p, i) => { pass.setBindGroup(0, binds[i]); pass.drawIndexed(p.count, plan.instances, p.start); });
        } else {
          pass.setBindGroup(0, binds[0]);
          const fed = plan.buffers.find((b) => s.slots.includes(b.global.name));
          pass.draw(settings.vertices ?? fed?.length ?? plan.vertices, plan.instances);
        }
        pass.end();
        if (turned) for (let i = 0; i < targets; i++) this.gpu.copy(encoder, s.raw[i].view, s.now[i].view, FORMAT, 'flip');
        previous = { target: s.now[0] };
      } else if (plan.image) {
        const image = [...s.images.values()][0];
        s.now[0] = this.target(s.now[0], w, h, FORMAT, colour);
        this.gpu.copy(encoder, image.view, s.now[0].view, FORMAT, plan.convention === 'opengl' ? 'flip' : 'copy');
        previous = { target: s.now[0] };
      }
      if (previous && (show === null || show === plan.item.key || order.get(show) === undefined)) final = previous.target;
    }

    const screen = this.context.getCurrentTexture().createView();
    if (final) this.gpu.copy(encoder, final.view, screen, this.format, 'show');
    else encoder.beginRenderPass({ colorAttachments: [{ view: screen, loadOp: 'clear', storeOp: 'store', clearValue: clear }] }).end();
    device.queue.submit([encoder.finish()]);
    // What a pass drew now is what an effect that accumulates reads in the next frame.
    for (const key of feedback) { const s = this.states.get(key); if (s) [s.now, s.last] = [s.last, s.now]; }
  }

  private storage(s: State, plan: Plan, b: Plan['buffers'][number]): Buffer {
    const bytes = Math.max(16, Math.ceil((b.fixed ? b.global.size : b.offset + b.stride * b.length) / 16) * 16);
    if (bytes > MAX_BUFFER) throw new Error(`${b.global.label} needs ${Math.round(bytes / 1048576)} MB. Use fewer elements.`);
    const mesh = b.fill === 'mesh' ? plan.item.mesh : null, signature = `${bytes}|${b.fill}|${mesh?.id}`, old = s.storages.get(b.global.name);
    if (old?.signature === signature) return old;
    old?.buffer.destroy();
    const { device } = this.gpu;
    const buffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    if (b.fill === 'random') {
      const v = new Float32Array(bytes / 4);
      for (let i = 0; i < v.length; i++) v[i] = Math.random();
      device.queue.writeBuffer(buffer, 0, v);
    } else if (mesh) device.queue.writeBuffer(buffer, b.offset, meshInto(mesh, b), 0, Math.min(bytes - b.offset, mesh.vertices * b.stride));
    const made = { buffer, signature, bytes };
    s.storages.set(b.global.name, made);
    return made;
  }

  private vertices(s: State, plan: Plan, mesh: Mesh): Buffer {
    const inputs = plan.inputs.filter((i) => !i.source.startsWith('@')), signature = `${mesh.id}|${inputs.map((i) => i.source + JSON.stringify(i.type)).join()}`;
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

  dispose() { this.building++; for (const s of this.states.values()) this.free(s); this.states.clear(); this.plans = []; this.context.unconfigure(); }
}

const targetsOf = (p: Plan) => Math.max(1, ...(p.fragment?.outputs ?? []).flatMap((o) => (o.location === undefined ? [] : [o.location + 1])));

function signatureOf(p: Plan): string {
  const s = p.item.settings, { buffers, slots } = vertexLayout(p);
  return JSON.stringify([p.item.module.code, p.convention, p.depth, s.cull, s.blend, s.topology, buffers, slots]);
}

/** One buffer with everything that comes from the model, plus one per storage buffer that feeds the vertex shader. */
function vertexLayout(plan: Plan): { buffers: GPUVertexBufferLayout[]; slots: string[] } {
  const buffers: GPUVertexBufferLayout[] = [], slots: string[] = [], own = plan.inputs.filter((i) => !i.source.startsWith('@'));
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

/** The model in the layout of a storage buffer, matching the members by name. */
function meshInto(mesh: Mesh, b: Plan['buffers'][number]): ArrayBuffer {
  const out = new ArrayBuffer(mesh.vertices * b.stride), f = new Float32Array(out), t = b.global.type;
  const of = t.kind === 'array' ? t.of : t.kind === 'struct' ? (t.members.at(-1)!.type as { of?: typeof t }).of : undefined;
  if (of?.kind !== 'struct') return out;
  for (const m of of.members) {
    if (m.type.kind !== 'vec' && m.type.kind !== 'scalar') continue;
    const size = m.type.kind === 'vec' ? m.type.n : 1, name = m.name.toLowerCase();
    const source = /pos|vert/.test(name) ? 'POSITION' : /norm/.test(name) ? 'NORMAL' : /tan/.test(name) ? 'TANGENT' : /uv|tex|coord/.test(name) ? 'TEXCOORD_0' : /col/.test(name) ? 'COLOR_0' : '=0';
    const p = pack(mesh, [{ source, type: m.type }]), from = new Float32Array(p.data);
    for (let i = 0; i < mesh.vertices; i++) for (let k = 0; k < size; k++) f[(i * b.stride + m.offset) / 4 + k] = from[i * size + k];
  }
  return out;
}
