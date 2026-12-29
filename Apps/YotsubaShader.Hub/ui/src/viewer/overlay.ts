// What the viewer draws about the model instead of the shader: its normals, its texture coordinates and its bones.
import { multiply, type Mat4 } from './math';
import { pack, type Mesh } from './mesh';
import type { Moved } from './rig';

export type ModelView = 'shader' | 'wire' | 'normals' | 'uv' | 'bones';
const CODE = `
struct Info { clip: mat4x4f, model: mat4x4f, mode: vec4f }
@group(0) @binding(0) var<uniform> info: Info;
struct V { @builtin(position) p: vec4f, @location(0) n: vec3f, @location(1) uv: vec2f }
@vertex fn vs(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f) -> V { return V(info.clip * vec4f(p, 1.0), (info.model * vec4f(n, 0.0)).xyz, uv); }
@fragment fn fs(v: V) -> @location(0) vec4f {
  let n = v.n / max(length(v.n), 1e-6);
  if (info.mode.x == 0.0) { return vec4f(n * 0.5 + 0.5, 1.0); }
  if (info.mode.x == 1.0) {
    let cell = floor(v.uv * 10.0); let dark = select(1.0, 0.72, (i32(cell.x) + i32(cell.y)) % 2 != 0);
    let line = min(fract(v.uv.x * 10.0), fract(v.uv.y * 10.0));
    return vec4f(vec3f(fract(v.uv), 0.25) * dark + select(0.0, 0.25, line < 0.03), 1.0);
  }
  return vec4f(vec3f(0.32 + 0.3 * n.y + 0.12 * n.x), 1.0);
}
@vertex fn line(@location(0) p: vec3f) -> @builtin(position) vec4f { return info.clip * vec4f(p, 1.0); }
@fragment fn paint() -> @location(0) vec4f { return vec4f(1.0, 0.72, 0.2, 1.0); }`;

export class Overlay {
  private module: GPUShaderModule; private layout: GPUBindGroupLayout;
  private pipelines = new Map<string, GPURenderPipeline>();
  private meshes = new Map<string, { mesh: Mesh; base: GPUBuffer; uv: GPUBuffer; indices: GPUBuffer }>();
  private wires = new WeakMap<Mesh, { buffer: GPUBuffer; count: number }>();
  private info: GPUBuffer; private bind: GPUBindGroup; private lines: GPUBuffer | null = null;

  constructor(private device: GPUDevice, private format: GPUTextureFormat, private depth: GPUTextureFormat) {
    this.module = device.createShaderModule({ code: CODE });
    this.layout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} }] });
    this.info = device.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.bind = device.createBindGroup({ layout: this.layout, entries: [{ binding: 0, resource: { buffer: this.info } }] });
  }

  private pipeline(stride: number) {
    const key = String(stride);
    let p = this.pipelines.get(key);
    if (!p) this.pipelines.set(key, (p = this.device.createRenderPipeline({
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: { module: this.module, entryPoint: stride ? 'vs' : 'line', buffers: stride ? [
        { arrayStride: stride, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 16, format: 'float32x3' }] },
        { arrayStride: 8, attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }] }] : [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }] },
      fragment: { module: this.module, entryPoint: stride ? 'fs' : 'paint', targets: [{ format: this.format }] },
      primitive: { topology: stride ? 'triangle-list' : 'line-list' },
      depthStencil: { format: this.depth, depthWriteEnabled: !!stride, depthCompare: stride ? 'less-equal' : 'always' },
    })));
    return p;
  }

  private buffer(data: ArrayBuffer | ArrayBufferView<ArrayBuffer>, usage: number) {
    const b = this.device.createBuffer({ size: Math.max(16, data.byteLength), usage: usage | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(b, 0, data);
    return b;
  }

  /** The edges of the triangles, each one once. */
  wire(mesh: Mesh): { buffer: GPUBuffer; count: number } {
    let w = this.wires.get(mesh);
    if (w) return w;
    const { indices } = mesh, seen = new Set<number>(), out: number[] = [];
    for (let i = 0; i + 2 < indices.length; i += 3) for (let k = 0; k < 3; k++) {
      const a = indices[i + k], b = indices[i + ((k + 1) % 3)], key = Math.min(a, b) * 4294967296 + Math.max(a, b);
      if (!seen.has(key)) { seen.add(key); out.push(a, b); }
    }
    this.wires.set(mesh, (w = { buffer: this.buffer(new Uint32Array(out), GPUBufferUsage.INDEX), count: out.length }));
    return w;
  }

  draw(encoder: GPUCommandEncoder, to: GPUTextureView, depth: GPUTextureView, clear: number[], view: Exclude<ModelView, 'shader' | 'wire'>, mesh: Mesh, moved: Moved | null, model: Mat4, viewProjection: Mat4) {
    let m = this.meshes.get(mesh.id);
    if (m?.mesh !== mesh) {
      for (const b of m ? [m.base, m.uv, m.indices] : []) b.destroy();
      const four = { kind: 'vec', n: 4, comp: 'f32' } as const, two = { kind: 'vec', n: 2, comp: 'f32' } as const;
      m = { mesh, base: this.buffer(pack(mesh, [{ source: 'POSITION', type: four }, { source: 'NORMAL', type: four }]).data, GPUBufferUsage.VERTEX),
        uv: this.buffer(pack(mesh, [{ source: 'TEXCOORD_0', type: two }]).data, GPUBufferUsage.VERTEX), indices: this.buffer(mesh.indices as Uint32Array<ArrayBuffer>, GPUBufferUsage.INDEX) };
      this.meshes.set(mesh.id, m);
    }
    this.device.queue.writeBuffer(this.info, 0, new Float32Array([...multiply(viewProjection, model), ...model, { normals: 0, uv: 1, bones: 2 }[view], 0, 0, 0]));
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store', clearValue: clear }],
      depthStencilAttachment: { view: depth, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
    });
    pass.setBindGroup(0, this.bind);
    pass.setPipeline(this.pipeline(moved ? 64 : 32));
    pass.setVertexBuffer(0, moved ? moved.output : m.base); pass.setVertexBuffer(1, m.uv); pass.setIndexBuffer(m.indices, 'uint32');
    pass.drawIndexed(mesh.indices.length);
    if (view === 'bones' && moved) {
      const lines = boneLines(moved.poser.joints());
      if (lines.length) {
        if (!this.lines || this.lines.size < lines.byteLength) { this.lines?.destroy(); this.lines = this.device.createBuffer({ size: lines.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }); }
        this.device.queue.writeBuffer(this.lines, 0, lines);
        pass.setPipeline(this.pipeline(0)); pass.setVertexBuffer(0, this.lines); pass.draw(lines.length / 3);
      }
    }
    pass.end();
  }
}

type P = number[];
/** Each bone as a thin diamond that points to the next one, and a small cross where a bone has nothing before it. */
function boneLines(joints: { at: P; from: P | null }[]): Float32Array<ArrayBuffer> {
  const out: number[] = [], line = (a: P, b: P) => out.push(...a, ...b);
  for (const { at, from } of joints) {
    if (!from) { for (let k = 0; k < 3; k++) { const a = [...at], b = [...at]; a[k] -= 0.02; b[k] += 0.02; line(a, b); } continue; }
    const d = [at[0] - from[0], at[1] - from[1], at[2] - from[2]], long = Math.hypot(...d);
    if (long < 1e-5) continue;
    const helper = Math.abs(d[1]) < long * 0.9 ? [0, 1, 0] : [1, 0, 0];
    const cross = (a: P, b: P) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], unit = (a: P) => { const l = Math.hypot(...a) || 1; return a.map((x) => x / l); };
    const x = unit(cross(helper, d)), y = unit(cross(d, x)), r = long * 0.07;
    const ring = [[1, 0], [0, 1], [-1, 0], [0, -1]].map(([a, b]) => [0, 1, 2].map((k) => from[k] + d[k] * 0.14 + (x[k] * a + y[k] * b) * r));
    ring.forEach((p, i) => { line(from, p); line(p, at); line(p, ring[(i + 1) % 4]); });
  }
  return new Float32Array(out);
}
