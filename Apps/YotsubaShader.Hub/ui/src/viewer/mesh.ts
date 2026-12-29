import { cross, normalize, type Vec3 } from './math';
import { readRig, type Rig } from './rig';
import type { WType } from './wgsl';

export type Attribute = { size: number; data: Float32Array };
export type Material = { name: string; images: Record<string, number>; baseColor: number[] };
export type Mesh = {
  id: string; vertices: number; attributes: Map<string, Attribute>; indices: Uint32Array;
  parts: { start: number; count: number; material: number }[]; materials: Material[];
  /** Only in a model with animations. */
  rig?: Rig;
};

export const SHAPES = [
  { id: 'quad', label: 'Rectangle' }, { id: 'cube', label: 'Cube' }, { id: 'sphere', label: 'Sphere' },
  { id: 'torus', label: 'Torus' }, { id: 'plane', label: 'Floor' },
] as const;
export type Shape = (typeof SHAPES)[number]['id'];

type Vertex = { p: number[]; n: number[]; uv: number[]; t: number[] };

function build(id: string, vertices: Vertex[], indices: number[]): Mesh {
  const list = (k: keyof Vertex) => new Float32Array(vertices.flatMap((v) => v[k]));
  // Vertex colours follow the normal, so a shader that only paints them still shows the shape.
  const color = new Float32Array(vertices.flatMap((v) => [...v.n.map((c) => c * 0.5 + 0.5), 1]));
  return {
    id, vertices: vertices.length, indices: new Uint32Array(indices), parts: [{ start: 0, count: indices.length, material: -1 }], materials: [],
    attributes: new Map([
      ['POSITION', { size: 3, data: list('p') }], ['NORMAL', { size: 3, data: list('n') }], ['TEXCOORD_0', { size: 2, data: list('uv') }],
      ['TANGENT', { size: 4, data: list('t') }], ['COLOR_0', { size: 4, data: color }],
    ]),
  };
}

/** A grid of (columns × rows) cells over a function of u and v. */
function grid(id: string, columns: number, rows: number, at: (u: number, v: number) => Vertex): Mesh {
  const vertices: Vertex[] = [], indices: number[] = [];
  for (let y = 0; y <= rows; y++) for (let x = 0; x <= columns; x++) vertices.push(at(x / columns, y / rows));
  for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
    const a = y * (columns + 1) + x, b = a + columns + 1;
    indices.push(a, b, a + 1, a + 1, b, b + 1);
  }
  return build(id, vertices, indices);
}

const cache = new Map<string, Mesh>();
export function shape(id: Shape): Mesh {
  let m = cache.get(id);
  if (!m) cache.set(id, (m = make(id)));
  return m;
}

function make(id: Shape): Mesh {
  switch (id) {
    case 'quad': return grid(id, 1, 1, (u, v) => ({ p: [u * 2 - 1, 1 - v * 2, 0], n: [0, 0, 1], uv: [u, v], t: [1, 0, 0, 1] }));
    case 'plane': return grid(id, 64, 64, (u, v) => ({ p: [u * 3 - 1.5, 0, v * 3 - 1.5], n: [0, 1, 0], uv: [u, v], t: [1, 0, 0, 1] }));
    case 'sphere': return grid(id, 64, 32, (u, v) => {
      const a = u * Math.PI * 2, b = v * Math.PI, n = [Math.sin(b) * Math.sin(a), Math.cos(b), Math.sin(b) * Math.cos(a)];
      return { p: n, n, uv: [u, v], t: [Math.cos(a), 0, -Math.sin(a), 1] };
    });
    case 'torus': return grid(id, 96, 32, (u, v) => {
      const a = u * Math.PI * 2, b = -v * Math.PI * 2, r = 0.72 + 0.28 * Math.cos(b);
      return { p: [r * Math.sin(a), 0.28 * Math.sin(b), r * Math.cos(a)], n: [Math.cos(b) * Math.sin(a), Math.sin(b), Math.cos(b) * Math.cos(a)], uv: [u * 3, v], t: [Math.cos(a), 0, -Math.sin(a), 1] };
    });
    case 'cube': {
      const vertices: Vertex[] = [], indices: number[] = [], s = 0.8;
      const faces: [Vec3, Vec3][] = [[[1, 0, 0], [0, 0, -1]], [[-1, 0, 0], [0, 0, 1]], [[0, 1, 0], [1, 0, 0]], [[0, -1, 0], [1, 0, 0]], [[0, 0, 1], [1, 0, 0]], [[0, 0, -1], [-1, 0, 0]]];
      for (const [n, t] of faces) {
        const up = cross(n, t), a = vertices.length;
        for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]])
          vertices.push({ p: [0, 1, 2].map((i) => (n[i] + t[i] * (u * 2 - 1) + up[i] * (1 - v * 2)) * s), n, uv: [u, v], t: [...t, 1] });
        indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
      return build(id, vertices, indices);
    }
  }
}

/** The binary the service sends: header length, header as JSON, attributes as float32, indices as uint32, and what the animations need. */
export function readModel(id: string, buffer: ArrayBuffer): Mesh {
  const length = new DataView(buffer).getUint32(0, true), base = 4 + length;
  const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length)));
  const mesh: Mesh = {
    id, vertices: h.vertices, parts: h.parts, materials: h.materials,
    attributes: new Map(h.attributes.map((a: { name: string; size: number; offset: number }) => [a.name, { size: a.size, data: new Float32Array(buffer, base + a.offset, a.size * h.vertices) }])),
    indices: new Uint32Array(buffer, base + h.indexOffset, h.indices),
  };
  if (h.rig) mesh.rig = readRig(id, buffer, base, h, mesh);
  return mesh;
}

export const CONSTANTS = [{ id: '=0', label: 'Zero' }, { id: '=1', label: 'One' }, { id: '=index', label: 'Vertex number' }];

/** The data of the model that best matches what the shader declares: first the semantic, then the name. */
export function matchAttribute(input: { label: string; semantic?: string | null }, size: number, mesh: Mesh): string {
  const has = (n: string) => (mesh.attributes.has(n) ? n : null);
  const m = input.semantic?.match(/^([A-Za-z]+?)(\d+)$/), i = m ? +m[2] : 0;
  const bySemantic: Record<string, string> = {
    Position: i === 0 ? 'POSITION' : '', Normal: 'NORMAL', TextureCoordinate: `TEXCOORD_${i}`, Tangent: 'TANGENT', Binormal: 'BITANGENT',
    Color: `COLOR_${i}`, BlendIndices: `JOINTS_${i}`, BlendWeight: `WEIGHTS_${i}`,
  };
  const wanted = m && bySemantic[m[1]];
  if (wanted === 'BITANGENT') return wanted;
  if (wanted && has(wanted)) return wanted;
  const name = input.label.toLowerCase(), digit = +(name.match(/(\d)$/)?.[1] ?? 0);
  if (/bitan|binorm/.test(name)) return 'BITANGENT';
  if (/pos|vert/.test(name)) return 'POSITION';
  if (/norm/.test(name)) return 'NORMAL';
  if (/tan/.test(name) && has('TANGENT')) return 'TANGENT';
  if (/uv|tex|coord/.test(name)) return has(`TEXCOORD_${digit}`) ?? has('TEXCOORD_0') ?? '=0';
  if (/col|tint/.test(name)) return has(`COLOR_${digit}`) ?? has('COLOR_0') ?? '=1';
  if (/joint|bone/.test(name)) return has('JOINTS_0') ?? '=0';
  if (/weight/.test(name)) return has('WEIGHTS_0') ?? '=0';
  if (input.semantic === 'Location0' && size >= 2) return 'POSITION';
  return wanted?.startsWith('COLOR') ? '=1' : '=0';
}

/** The number a component takes when the attribute has fewer: 1 for the w of a position and for alpha. */
const missing = (source: string, k: number) => (k === 3 && /^(POSITION|COLOR)/.test(source) ? 1 : 0);

/** Packs the attributes the shader asks for, one after another, in a single vertex buffer. */
export function pack(mesh: Mesh, inputs: { source: string; type: WType }[]): { data: ArrayBuffer; stride: number; offsets: number[] } {
  const sizes = inputs.map((i) => (i.type.kind === 'vec' ? i.type.n : 1)), offsets: number[] = [];
  let stride = 0;
  for (const s of sizes) { offsets.push(stride); stride += s * 4; }
  const data = new ArrayBuffer(Math.max(4, stride * mesh.vertices)), f = new Float32Array(data), n = new Int32Array(data), step = stride / 4;
  inputs.forEach(({ source, type }, k) => {
    const comp = type.kind === 'vec' || type.kind === 'scalar' ? type.comp : 'f32', out = comp === 'f32' ? f : n;
    const attribute = source === 'BITANGENT' ? bitangents(mesh) : mesh.attributes.get(source);
    for (let v = 0, at = offsets[k] / 4; v < mesh.vertices; v++, at += step)
      for (let c = 0; c < sizes[k]; c++)
        out[at + c] = attribute ? (c < attribute.size ? attribute.data[v * attribute.size + c] : missing(source, c)) : source === '=1' ? 1 : source === '=index' ? v : 0;
  });
  return { data, stride, offsets };
}

function bitangents(mesh: Mesh): Attribute | undefined {
  const n = mesh.attributes.get('NORMAL')?.data, t = mesh.attributes.get('TANGENT')?.data;
  if (!n || !t) return undefined;
  const data = new Float32Array(mesh.vertices * 3);
  for (let i = 0; i < mesh.vertices; i++) {
    const b = normalize(cross([n[i * 3], n[i * 3 + 1], n[i * 3 + 2]], [t[i * 4], t[i * 4 + 1], t[i * 4 + 2]]));
    for (let k = 0; k < 3; k++) data[i * 3 + k] = b[k] * t[i * 4 + 3];
  }
  return { size: 3, data };
}
