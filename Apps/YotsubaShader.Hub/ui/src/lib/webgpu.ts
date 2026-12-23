// A small WebGPU renderer for the gallery: draws the WGSL the yotsuba CLI produces. The shaders use one uniform
// struct (Time, Resolution, Mouse, Frame) and build their own positions from the vertex index, so one triangle
// that covers the canvas is all that is needed.

import {
  readLayout, readResources, autoName, defaultValue, defaultImage, imageUrl, emptySettings,
  type Layout, type Leaf, type Resource, type Settings, type SamplerSettings,
} from './uniforms';

/** What the last shader that built declares; the inspector is drawn from it. */
export type Declared = { leaves: Leaf[]; textures: string[]; samplers: string[] };

/** Vertex inputs the shader reads from buffers: `@location(n) name: type`, as parameters or as members of a struct parameter. */
export function readVertexInputs(wgsl: string, entry: string) {
  const params = wgsl.match(new RegExp(`fn\\s+${entry}\\s*\\(([\\s\\S]*?)\\)\\s*->`))?.[1] ?? '';
  let text = params;
  for (const p of params.matchAll(/:\s*(\w+)\s*(?=,|$)/g))
    text += ',' + (wgsl.match(new RegExp(`struct\\s+${p[1]}\\s*\\{([^}]*)\\}`))?.[1] ?? '');
  return [...text.matchAll(/@location\((\d+)\)\s*(\w+)\s*:\s*(f32|vec([234])<f32>|vec([234])f)/g)]
    .map((m) => ({ location: +m[1], name: m[2].toLowerCase(), size: +(m[4] ?? m[5] ?? 1) }));
}

/** One triangle that covers the canvas. Texture coordinates start at the bottom left, matching the flip done when drawing. */
function vertexValues(name: string): number[][] {
  if (name.includes('position')) return [[-1, -1, 0, 1], [3, -1, 0, 1], [-1, 3, 0, 1]];
  if (name.includes('uv') || name.includes('texcoord')) return [[0, 1, 0, 1], [2, 1, 0, 1], [0, -1, 0, 1]];
  if (name.includes('color')) return [[1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 1]];
  return [[0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 1]];
}

const BLIT = `
@group(0) @binding(0) var scene: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let size = vec2<i32>(textureDimensions(scene));
  return textureLoad(scene, vec2<i32>(i32(pos.x), size.y - 1 - i32(pos.y)), 0);
}`;

export class ShaderRenderer {
  private pipeline: GPURenderPipeline | null = null;
  private bind: GPUBindGroup | null = null;
  private buffer: GPUBuffer | null = null;
  private layout: Layout | null = null;
  private vertices: GPUBuffer[] = [];
  private group = 0;
  private bindLayout: GPUBindGroupLayout | null = null;
  private resources: Resource[] = [];
  private textures = new Map<string, GPUTextureView>();
  private samplers = new Map<string, GPUSampler>();
  /** What the inspector set. Read on every frame, so a change shows at once. */
  settings: Settings = emptySettings();
  declared: Declared = { leaves: [], textures: [], samplers: [] };
  // The shader's clock, which the inspector can pause, move and speed up.
  time = 0;
  speed = 1;
  paused = false;
  /** The values of the last frame, so the inspector can show what the automatic ones are. */
  current = new Map<string, number[]>();
  // The shaders are written with the origin at the bottom left (as in GL), but WebGPU puts it at the top left. They draw into
  // `scene` and a small pass copies it to the canvas upside down, which is the same as evaluating them with a flipped y.
  private scene: GPUTexture | null = null;
  private blit!: GPURenderPipeline;
  private blitBind: GPUBindGroup | null = null;
  private ctx: GPUCanvasContext;
  private format: GPUTextureFormat;
  private raf = 0;
  private last = performance.now();
  private frame = 0;
  private mouse = [0, 0, 0, 0];
  private observer: ResizeObserver;

  private constructor(private canvas: HTMLCanvasElement, private device: GPUDevice) {
    this.ctx = canvas.getContext('webgpu')!;
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.ctx.configure({ device, format: this.format, alphaMode: 'opaque' });
    this.blit = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: device.createShaderModule({ code: BLIT }), entryPoint: 'vs' },
      fragment: { module: device.createShaderModule({ code: BLIT }), entryPoint: 'fs', targets: [{ format: this.format }] },
    });
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
    const rect = () => canvas.getBoundingClientRect();
    canvas.addEventListener('pointermove', (e) => {
      const r = rect(), k = canvas.width / r.width;
      this.mouse[0] = (e.clientX - r.left) * k; this.mouse[1] = canvas.height - (e.clientY - r.top) * k;
    });
    canvas.addEventListener('pointerdown', () => { this.mouse[2] = this.mouse[0]; this.mouse[3] = this.mouse[1]; });
    device.lost.then(() => cancelAnimationFrame(this.raf));
  }

  /** A renderer, or the reason there is none (no WebGPU in this window, or no adapter). */
  static async create(canvas: HTMLCanvasElement): Promise<ShaderRenderer | string> {
    if (!('gpu' in navigator)) return 'WebGPU is not available in this window.';
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return 'No graphics adapter supports WebGPU on this computer.';
    return new ShaderRenderer(canvas, await adapter.requestDevice());
  }

  private resize() {
    const k = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * k)), h = Math.max(1, Math.round(this.canvas.clientHeight * k));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
  }

  /** Loads an image once; returns its view or why it could not load. */
  private async texture(url: string): Promise<GPUTextureView | string> {
    const have = this.textures.get(url);
    if (have) return have;
    try {
      const blob = await (await fetch(url)).blob();
      let bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none' });
      const big = Math.max(bitmap.width, bitmap.height);
      if (big > 2048)
        bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none', resizeWidth: Math.max(1, Math.round((bitmap.width * 2048) / big)), resizeHeight: Math.max(1, Math.round((bitmap.height * 2048) / big)) });
      const tex = this.device.createTexture({
        size: [bitmap.width, bitmap.height], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex }, [bitmap.width, bitmap.height]);
      const view = tex.createView();
      this.textures.set(url, view);
      return view;
    } catch (e) {
      return `Could not load the image: ${e instanceof Error ? e.message : e}`;
    }
  }

  private sampler(o: SamplerSettings) {
    const key = `${o.filter}|${o.wrap}`;
    let sampler = this.samplers.get(key);
    if (!sampler) {
      sampler = this.device.createSampler({ magFilter: o.filter, minFilter: o.filter, mipmapFilter: o.filter, addressModeU: o.wrap, addressModeV: o.wrap });
      this.samplers.set(key, sampler);
    }
    return sampler;
  }

  /** The bind group for the chosen images and samplers, or what is wrong with them. */
  private async bindings(layout: Layout | null, resources: Resource[], bindLayout: GPUBindGroupLayout, buffer: GPUBuffer | null): Promise<GPUBindGroup | string> {
    const entries: GPUBindGroupEntry[] = [];
    if (layout && buffer) entries.push({ binding: layout.binding, resource: { buffer } });
    for (const r of resources) {
      if (r.kind === 'sampler') {
        const chosen = this.settings.samplers[r.name] ?? { filter: 'linear', wrap: 'repeat' };
        entries.push({ binding: r.binding, resource: this.sampler(chosen) });
      } else {
        const view = await this.texture(this.settings.images[r.name]?.url ?? imageUrl(defaultImage(r.name)));
        if (typeof view === 'string') return view;
        entries.push({ binding: r.binding, resource: view });
      }
    }
    return this.device.createBindGroup({ layout: bindLayout, entries });
  }

  /** Applies a change of image or sampler to the running shader. */
  async rebind(): Promise<string | null> {
    if (!this.bindLayout) return null;
    const bind = await this.bindings(this.layout, this.resources, this.bindLayout, this.buffer);
    if (typeof bind === 'string') return bind;
    this.bind = bind;
    return null;
  }

  /** Builds the pipeline for a new WGSL module. Returns what is wrong with it, or null; the last good one keeps drawing. */
  async setShader(wgsl: string): Promise<string | null> {
    const entry = (stage: string) => wgsl.match(new RegExp(`@${stage}\\s+fn\\s+(\\w+)`))?.[1];
    const vs = entry('vertex'), fs = entry('fragment');
    if (!vs || !fs) return 'The shader needs a vertex and a fragment entry point.';
    const { layout, error } = readLayout(wgsl);
    if (error) return error;

    const d = this.device;
    d.pushErrorScope('validation');
    const module = d.createShaderModule({ code: wgsl });
    const info = await module.getCompilationInfo();
    const bad = info.messages.filter((m) => m.type === 'error');
    if (bad.length) { await d.popErrorScope(); return bad.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'); }

    const resources = readResources(wgsl);
    const group = layout?.group ?? resources[0]?.group ?? 0;
    if (resources.some((r) => r.group !== group)) { await d.popErrorScope(); return 'The live preview only supports one bind group.'; }
    // Declared explicitly: a value or texture the shader does not read yet still has its place, so it can be declared first.
    const visibility = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const bindLayout = layout || resources.length ? d.createBindGroupLayout({
      entries: [
        ...(layout ? [{ binding: layout.binding, visibility, buffer: {} }] : []),
        ...resources.map((r) => (r.kind === 'sampler' ? { binding: r.binding, visibility, sampler: {} } : { binding: r.binding, visibility, texture: {} })),
      ],
    }) : null;

    const inputs = readVertexInputs(wgsl, vs);
    const vertices = inputs.map((input) => {
      const data = new Float32Array(vertexValues(input.name).flatMap((v) => v.slice(0, input.size)));
      const vb = d.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      d.queue.writeBuffer(vb, 0, data);
      return vb;
    });
    const groups: GPUBindGroupLayout[] = [];
    if (bindLayout) {
      for (let i = 0; i < group; i++) groups.push(d.createBindGroupLayout({ entries: [] }));
      groups.push(bindLayout);
    }
    const pipeline = d.createRenderPipeline({
      layout: d.createPipelineLayout({ bindGroupLayouts: groups }),
      vertex: {
        module, entryPoint: vs,
        buffers: inputs.map((i) => ({
          arrayStride: i.size * 4,
          attributes: [{ shaderLocation: i.location, offset: 0, format: (i.size === 1 ? 'float32' : `float32x${i.size}`) as GPUVertexFormat }],
        })),
      },
      fragment: { module, entryPoint: fs, targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list' },
    });
    const buffer = layout ? d.createBuffer({ size: layout.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }) : null;
    const bind = bindLayout ? await this.bindings(layout, resources, bindLayout, buffer) : null;
    const failure = await d.popErrorScope();
    if (failure || typeof bind === 'string') {
      buffer?.destroy(); vertices.forEach((v) => v.destroy());
      const message = failure?.message ?? (bind as string);
      // The compiler packs `float[]` and `float2[]` tightly, which WebGPU does not allow in a uniform buffer.
      return message.includes('stride multiple of 16')
        ? `${message}\nIn the live preview, declare the array as a float4[] (or vec4[]) instead.` : message;
    }

    this.vertices.forEach((v) => v.destroy());
    this.buffer?.destroy();
    Object.assign(this, { pipeline, bind, bindLayout, buffer, layout, resources, vertices, group });
    this.declared = {
      leaves: layout?.leaves ?? [],
      textures: resources.filter((r) => r.kind === 'texture').map((r) => r.name),
      samplers: resources.filter((r) => r.kind === 'sampler').map((r) => r.name),
    };
    if (!this.raf) { this.last = performance.now(); this.loop(); }
    return null;
  }

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    if (!this.paused) this.time += ((now - this.last) / 1000) * this.speed;
    this.last = now;
    if (!document.hidden) this.drawFrame(this.time);
  };

  /** Draws one frame as if `time` seconds had passed. */
  drawFrame(time: number) {
    if (!this.pipeline) return;
    this.resize();
    const d = this.device;
    if (this.layout && this.buffer) {
      const data = new ArrayBuffer(this.layout.size);
      const views = { f32: new Float32Array(data), i32: new Int32Array(data), u32: new Uint32Array(data) };
      for (const leaf of this.layout.leaves) {
        const auto = autoName(leaf);
        let value: number[];
        if (auto && !this.settings.manual.includes(leaf.path)) {
          value = auto === 'time' ? [time] : auto === 'frame' ? [this.frame]
            : auto === 'resolution' ? [this.canvas.width, this.canvas.height, 1] : this.mouse;
        } else value = this.settings.values[leaf.path] ?? defaultValue(leaf);
        this.current.set(leaf.path, value);
        const t = leaf.type, at = leaf.offset / 4;
        if (t.kind === 'mat') {
          const stride = t.rows === 2 ? 2 : 4;
          for (let c = 0; c < t.cols; c++) for (let r = 0; r < t.rows; r++) views.f32[at + c * stride + r] = value[c * t.rows + r] ?? 0;
        } else {
          const n = t.kind === 'vec' ? t.n : 1;
          for (let i = 0; i < n; i++) views[t.comp][at + i] = value[i] ?? 0;
        }
      }
      d.queue.writeBuffer(this.buffer, 0, data);
    }
    this.frame++;
    if (!this.scene || this.scene.width !== this.canvas.width || this.scene.height !== this.canvas.height) {
      this.scene?.destroy();
      this.scene = d.createTexture({
        size: [this.canvas.width, this.canvas.height], format: this.format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.blitBind = d.createBindGroup({ layout: this.blit.getBindGroupLayout(0), entries: [{ binding: 0, resource: this.scene.createView() }] });
    }
    const enc = d.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: this.scene.createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
    });
    pass.setPipeline(this.pipeline);
    if (this.bind) pass.setBindGroup(this.group, this.bind);
    this.vertices.forEach((v, slot) => pass.setVertexBuffer(slot, v));
    pass.draw(3);
    pass.end();
    const out = enc.beginRenderPass({
      colorAttachments: [{ view: this.ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    });
    out.setPipeline(this.blit);
    out.setBindGroup(0, this.blitBind!);
    out.draw(3);
    out.end();
    d.queue.submit([enc.finish()]);
  }

  restart() { this.time = 0; this.frame = 0; }

  destroy() {
    cancelAnimationFrame(this.raf); this.raf = 0;
    this.observer.disconnect();
    this.buffer?.destroy();
    this.vertices.forEach((v) => v.destroy());
    this.scene?.destroy();
    this.device.destroy();
  }
}
