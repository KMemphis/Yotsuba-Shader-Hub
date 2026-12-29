// The animations of a model: the pose of its nodes at one moment, the matrix of each bone and the morph targets.
import type { Mesh } from './mesh';

type Node = { parent: number; matrix: number[]; t: number[]; r: number[]; s: number[]; weights: number[] };
type Channel = { node: number; path: 't' | 'r' | 's' | 'w'; mode: 'linear' | 'step' | 'cubic'; size: number; times: Float32Array; values: Float32Array };
export type Clip = { duration: number; channels: Channel[] };
export type Rig = {
  influences: number; fit: number[]; nodes: Node[];
  palette: { node: number; inverse: number[] }[];
  morphs: { node: number; target: number; start: number; count: number }[];
  clips: { name: string; duration: number }[];
  /** Position, normal and tangent of each vertex before anything moves them: 3 + 3 + 4 numbers. */
  bind: Float32Array; joints: Uint32Array; weights: Float32Array;
  /** The vertices of every morph target, one after another, and how much they move: position and normal. */
  moved: Uint32Array; deltas: Float32Array;
  /** The same model for a shader that moves the bones itself: still vertices, with the matrices they need. */
  still: Mesh;
};

export function readRig(id: string, buffer: ArrayBuffer, base: number, h: Record<string, never> & { rig: Omit<Rig, 'bind'> & Record<'bind' | 'joints' | 'weights' | 'moved' | 'deltas', number> }, mesh: Mesh): Rig {
  const r = h.rig, n = mesh.vertices, k = r.influences, moved = r.morphs.reduce((sum, m) => sum + m.count, 0);
  const bind = new Float32Array(buffer, base + r.bind, n * 10), joints = new Uint32Array(buffer, base + r.joints, n * k), weights = new Float32Array(buffer, base + r.weights, n * k);
  const take = (size: number, at: (v: number, c: number) => number) => { const data = new Float32Array(n * size); for (let v = 0; v < n; v++) for (let c = 0; c < size; c++) data[v * size + c] = at(v, c); return { size, data }; };
  const still: Mesh = {
    ...mesh, id: `${id}#still`, attributes: new Map([...mesh.attributes,
      ['POSITION', take(3, (v, c) => bind[v * 10 + c])], ['NORMAL', take(3, (v, c) => bind[v * 10 + 3 + c])],
      ...(mesh.attributes.has('TANGENT') ? [['TANGENT', take(4, (v, c) => bind[v * 10 + 6 + c])] as const] : []),
      ['JOINTS_0', take(4, (v, c) => joints[v * k + c])], ['WEIGHTS_0', take(4, (v, c) => weights[v * k + c])]]),
  };
  return { ...r, bind, joints, weights, moved: new Uint32Array(buffer, base + r.moved, moved), deltas: new Float32Array(buffer, base + r.deltas, moved * 6), still };
}

export function readClip(buffer: ArrayBuffer): Clip {
  const length = new DataView(buffer).getUint32(0, true), h = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length)));
  const data = new Float32Array(buffer, 4 + length);
  return {
    duration: h.duration,
    channels: h.channels.map((c: { node: number; path: Channel['path']; mode: Channel['mode']; keys: number; at: number; end: number }) => {
      const values = data.subarray(c.at + c.keys, c.end);
      return { node: c.node, path: c.path, mode: c.mode, times: data.subarray(c.at, c.at + c.keys), values, size: values.length / c.keys / (c.mode === 'cubic' ? 3 : 1) };
    }),
  };
}

/** The value of a channel at one moment, as glTF defines it. */
export function sample(c: Channel, time: number, out: number[]): number[] {
  const { times, values, size, mode } = c, last = times.length - 1, cubic = mode === 'cubic', at = (key: number, part = 1) => (cubic ? key * 3 + part : key) * size;
  const copy = (from: number) => { for (let i = 0; i < size; i++) out[i] = values[from + i]; return out; };
  if (time <= times[0]) return copy(at(0));
  if (time >= times[last]) return copy(at(last));
  let low = 0, high = last;
  while (high - low > 1) { const middle = (low + high) >> 1; if (times[middle] <= time) low = middle; else high = middle; }
  if (mode === 'step') return copy(at(low));
  const span = times[high] - times[low], u = span > 0 ? (time - times[low]) / span : 0, a = at(low), b = at(high);
  if (cubic) {
    const u2 = u * u, u3 = u2 * u, out0 = at(low, 2), in1 = at(high, 0);
    for (let i = 0; i < size; i++)
      out[i] = (2 * u3 - 3 * u2 + 1) * values[a + i] + (u3 - 2 * u2 + u) * span * values[out0 + i] + (3 * u2 - 2 * u3) * values[b + i] + (u3 - u2) * span * values[in1 + i];
    return c.path === 'r' ? unit(out) : out;
  }
  if (c.path !== 'r') { for (let i = 0; i < size; i++) out[i] = values[a + i] + (values[b + i] - values[a + i]) * u; return out; }
  let dot = 0;
  for (let i = 0; i < 4; i++) dot += values[a + i] * values[b + i];
  const turn = dot < 0 ? -1 : 1, angle = Math.acos(Math.min(1, Math.abs(dot))), sin = Math.sin(angle);
  const ka = sin > 1e-4 ? Math.sin((1 - u) * angle) / sin : 1 - u, kb = (sin > 1e-4 ? Math.sin(u * angle) / sin : u) * turn;
  for (let i = 0; i < 4; i++) out[i] = values[a + i] * ka + values[b + i] * kb;
  return unit(out);
}
const unit = (q: number[]) => { const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1; for (let i = 0; i < 4; i++) q[i] /= l; return q; };

function multiplyAt(out: Float32Array, o: number, a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number) {
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++)
    out[o + c * 4 + r] = a[i + r] * b[j + c * 4] + a[i + 4 + r] * b[j + c * 4 + 1] + a[i + 8 + r] * b[j + c * 4 + 2] + a[i + 12 + r] * b[j + c * 4 + 3];
}

function compose(out: Float32Array, o: number, t: number[], [x, y, z, w]: number[], s: number[]) {
  out[o] = (1 - 2 * (y * y + z * z)) * s[0]; out[o + 1] = 2 * (x * y + z * w) * s[0]; out[o + 2] = 2 * (x * z - y * w) * s[0]; out[o + 3] = 0;
  out[o + 4] = 2 * (x * y - z * w) * s[1]; out[o + 5] = (1 - 2 * (x * x + z * z)) * s[1]; out[o + 6] = 2 * (y * z + x * w) * s[1]; out[o + 7] = 0;
  out[o + 8] = 2 * (x * z + y * w) * s[2]; out[o + 9] = 2 * (y * z - x * w) * s[2]; out[o + 10] = (1 - 2 * (x * x + y * y)) * s[2]; out[o + 11] = 0;
  out[o + 12] = t[0]; out[o + 13] = t[1]; out[o + 14] = t[2]; out[o + 15] = 1;
}

/** Works out the pose of a model. Keeps its own memory, so nothing is created in each frame. */
export class Poser {
  /** One matrix for each bone, or for each node that has a mesh without bones. */
  readonly palette: Float32Array<ArrayBuffer>;
  /** The vertices with the morph targets applied. */
  readonly vertices: Float32Array<ArrayBuffer>;
  private local: Float32Array; private world: Float32Array; private temporary = new Float32Array(16);
  private order: number[] = [];
  private applied: number[];

  constructor(readonly rig: Rig) {
    const n = rig.nodes.length, seen = new Uint8Array(n);
    this.palette = new Float32Array(Math.max(1, rig.palette.length) * 16);
    this.vertices = new Float32Array(rig.bind);
    this.local = new Float32Array(n * 16); this.world = new Float32Array(n * 16);
    this.applied = rig.morphs.map(() => 0);
    // The parents go first.
    const visit = (i: number) => { if (seen[i]) return; seen[i] = 1; if (rig.nodes[i].parent >= 0) visit(rig.nodes[i].parent); this.order.push(i); };
    for (let i = 0; i < n; i++) visit(i);
  }

  /** Where each bone starts and ends now, in the space of the model on screen. */
  joints(): { at: number[]; from: number[] | null }[] {
    const { nodes, palette, fit } = this.rig, own = new Set(palette.map((p) => p.node));
    const place = (n: number) => { const [x, y, z] = [12, 13, 14].map((k) => this.world[n * 16 + k]); return [0, 1, 2].map((r) => fit[r] * x + fit[4 + r] * y + fit[8 + r] * z + fit[12 + r]); };
    return [...own].map((n) => {
      let up = nodes[n].parent;
      while (up >= 0 && !own.has(up)) up = nodes[up].parent;
      return { at: place(n), from: up >= 0 ? place(up) : null };
    });
  }

  /** Without a clip it is the pose the model was saved with. Says whether the vertices changed. */
  set(clip: Clip | null, time: number): boolean {
    const { nodes, palette, morphs, fit } = this.rig, moving = new Map<number, Partial<Record<Channel['path'], number[]>>>();
    for (const c of clip?.channels ?? []) {
      let of = moving.get(c.node);
      if (!of) moving.set(c.node, (of = {}));
      of[c.path] = sample(c, time, []);
    }
    for (const i of this.order) {
      const n = nodes[i], m = moving.get(i);
      if (m && (m.t || m.r || m.s)) compose(this.local, i * 16, m.t ?? n.t, m.r ?? n.r, m.s ?? n.s); else this.local.set(n.matrix, i * 16);
      if (n.parent >= 0) multiplyAt(this.world, i * 16, this.world, n.parent * 16, this.local, i * 16); else this.world.set(this.local.subarray(i * 16, i * 16 + 16), i * 16);
    }
    palette.forEach((p, i) => { multiplyAt(this.temporary, 0, this.world, p.node * 16, p.inverse, 0); multiplyAt(this.palette, i * 16, fit, 0, this.temporary, 0); });

    const next = morphs.map((m) => (moving.get(m.node)?.w ?? nodes[m.node].weights)[m.target] ?? 0);
    if (next.every((w, i) => w === this.applied[i])) return false;
    const { bind, moved, deltas } = this.rig, out = this.vertices;
    morphs.forEach((m, i) => { if (this.applied[i]) for (let k = m.start; k < m.start + m.count; k++) { const v = moved[k] * 10; for (let c = 0; c < 6; c++) out[v + c] = bind[v + c]; } });
    morphs.forEach((m, i) => { if (next[i]) for (let k = m.start; k < m.start + m.count; k++) { const v = moved[k] * 10; for (let c = 0; c < 6; c++) out[v + c] += deltas[k * 6 + c] * next[i]; } });
    this.applied = next;
    return true;
  }
}

/** Where each attribute is in the moved vertices, which take 64 bytes: four vectors of four. */
export const MOVED: Record<string, number> = { POSITION: 0, NORMAL: 16, TANGENT: 32, BITANGENT: 48 };

const MOVE = `
struct Info { vertices: u32, influences: u32 }
struct Out { position: vec4f, normal: vec4f, tangent: vec4f, bitangent: vec4f }
@group(0) @binding(0) var<uniform> info: Info;
@group(0) @binding(1) var<storage, read> still: array<f32>;
@group(0) @binding(2) var<storage, read> joints: array<u32>;
@group(0) @binding(3) var<storage, read> weights: array<f32>;
@group(0) @binding(4) var<storage, read> bones: array<mat4x4f>;
@group(0) @binding(5) var<storage, read_write> moved: array<Out>;
fn unit(v: vec3f) -> vec3f { let l = length(v); return select(vec3f(0.0), v / l, l > 1e-20); }
@compute @workgroup_size(64) fn pose(@builtin(global_invocation_id) id: vec3u) {
  let v = id.x;
  if (v >= info.vertices) { return; }
  var m = mat4x4f();
  for (var i = 0u; i < info.influences; i++) {
    let k = v * info.influences + i;
    if (weights[k] != 0.0) { m += bones[joints[k]] * weights[k]; }
  }
  let a = v * 10u;
  let p = vec3f(still[a], still[a + 1u], still[a + 2u]);
  let n = vec3f(still[a + 3u], still[a + 4u], still[a + 5u]);
  let t = vec3f(still[a + 6u], still[a + 7u], still[a + 8u]);
  // The normals keep straight when a bone is stretched more in one direction than in another.
  let x = cross(m[1].xyz, m[2].xyz);
  let side = select(1.0, -1.0, dot(m[0].xyz, x) < 0.0);
  let normal = unit((x * n.x + cross(m[2].xyz, m[0].xyz) * n.y + cross(m[0].xyz, m[1].xyz) * n.z) * side);
  let tangent = unit(m[0].xyz * t.x + m[1].xyz * t.y + m[2].xyz * t.z);
  let w = still[a + 9u];
  moved[v] = Out(vec4f((m * vec4f(p, 1.0)).xyz, 1.0), vec4f(normal, 0.0), vec4f(tangent, w), vec4f(cross(normal, tangent) * w, 0.0));
}`;

/** Writes the moved vertices with the layout of a storage buffer of the shader. */
const COPY = `
struct Info { vertices: u32, offset: u32, stride: u32, members: u32, to: vec4u, size: vec4u, part: vec4u }
@group(0) @binding(0) var<uniform> info: Info;
@group(0) @binding(1) var<storage, read> moved: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(64) fn copy_out(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= info.vertices) { return; }
  for (var m = 0u; m < info.members; m++) {
    let v = moved[id.x * 4u + info.part[m]];
    for (var c = 0u; c < info.size[m]; c++) {
      let at = info.offset + id.x * info.stride + info.to[m] + c;
      if (at < arrayLength(&out)) { out[at] = v[c]; }
    }
  }
}`;

/** The pipelines that move models, made once for each graphics device. */
export class Movers {
  readonly move: GPUComputePipeline; readonly copy: GPUComputePipeline;
  constructor(readonly device: GPUDevice) {
    const make = (code: string, entryPoint: string) => device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint } });
    this.move = make(MOVE, 'pose'); this.copy = make(COPY, 'copy_out');
  }
}

/** A model on the graphics card, moved before the shaders see it: any shader works without knowing about bones. */
export class Moved {
  readonly poser: Poser;
  readonly output: GPUBuffer;
  private still: GPUBuffer; private bones: GPUBuffer; private all: GPUBuffer[] = []; private bind: GPUBindGroup;
  private copies = new WeakMap<GPUBuffer, GPUBindGroup>();

  constructor(private movers: Movers, readonly mesh: Mesh) {
    const { device } = movers, rig = mesh.rig!, S = GPUBufferUsage.STORAGE;
    const make = (data: ArrayBufferView<ArrayBuffer> | number, usage: number) => {
      const buffer = device.createBuffer({ size: Math.max(16, typeof data === 'number' ? data : data.byteLength), usage: usage | GPUBufferUsage.COPY_DST });
      if (typeof data !== 'number') device.queue.writeBuffer(buffer, 0, data);
      this.all.push(buffer);
      return buffer;
    };
    this.poser = new Poser(rig);
    this.still = make(this.poser.vertices, S); this.bones = make(this.poser.palette, S); this.output = make(mesh.vertices * 64, S | GPUBufferUsage.VERTEX);
    const buffers = [make(new Uint32Array([mesh.vertices, rig.influences]), GPUBufferUsage.UNIFORM), this.still, make(rig.joints as Uint32Array<ArrayBuffer>, S), make(rig.weights as Float32Array<ArrayBuffer>, S), this.bones, this.output];
    this.bind = device.createBindGroup({ layout: movers.move.getBindGroupLayout(0), entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) });
  }

  private run(encoder: GPUCommandEncoder, pipeline: GPUComputePipeline, bind: GPUBindGroup) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(Math.ceil(this.mesh.vertices / 64)); pass.end();
  }

  pose(encoder: GPUCommandEncoder, clip: Clip | null, time: number) {
    const { queue } = this.movers.device;
    if (this.poser.set(clip, time)) queue.writeBuffer(this.still, 0, this.poser.vertices);
    queue.writeBuffer(this.bones, 0, this.poser.palette);
    this.run(encoder, this.movers.move, this.bind);
  }

  /** `members` are, for each member of the struct, the attribute, its place in bytes and how many numbers it has. */
  copyInto(encoder: GPUCommandEncoder, target: GPUBuffer, offset: number, stride: number, members: { source: string; offset: number; size: number }[]) {
    let bind = this.copies.get(target);
    if (!bind) {
      const { device } = this.movers, list = members.filter((m) => m.source in MOVED).slice(0, 4), four = (f: (m: (typeof list)[number]) => number) => [0, 1, 2, 3].map((i) => (list[i] ? f(list[i]) : 0));
      const info = new Uint32Array([this.mesh.vertices, offset / 4, stride / 4, list.length, ...four((m) => m.offset / 4), ...four((m) => m.size), ...four((m) => MOVED[m.source] / 16)]);
      const buffer = device.createBuffer({ size: info.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(buffer, 0, info); this.all.push(buffer);
      this.copies.set(target, (bind = device.createBindGroup({ layout: this.movers.copy.getBindGroupLayout(0), entries: [buffer, this.output, target].map((b, binding) => ({ binding, resource: { buffer: b } })) })));
    }
    this.run(encoder, this.movers.copy, bind);
  }

  destroy() { for (const b of this.all) b.destroy(); }
}
