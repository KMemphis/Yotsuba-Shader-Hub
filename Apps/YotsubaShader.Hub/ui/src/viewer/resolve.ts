// Decides how each pass runs: what the person chose plus a sensible value for everything they did not. The renderer
// draws this and the inspector shows it, so what is on screen is always what the controls say.
import { matchAttribute, type Material, type Mesh, type Shape } from './mesh';
import { autoOf, isDirection, leavesOf, usesRowVectors, type AutoId, type Hint, type Leaf } from './values';
import type { Timeline } from './tracks';
import { elements, parseType, type Global, type Module, type Param, type WType } from './wgsl';

export type AssetRef = { id: string; name: string };
export type TextureSource =
  | { kind: 'previous' }
  | { kind: 'pass'; key: string; target?: number }
  | { kind: 'asset'; asset: AssetRef }
  | { kind: 'builtin'; id: string }
  | { kind: 'model'; channel: string }
  /** The HDRI of the project, the song and the webcam. */
  | { kind: 'environment' } | { kind: 'music' } | { kind: 'camera' };
export type SamplerChoice = { filter: GPUFilterMode; wrap: GPUAddressMode };
export type Convention = 'direct3d' | 'opengl' | 'vulkan';
export type Geometry = 'none' | 'model' | Shape;
export type BufferFill = 'zero' | 'random' | 'mesh';
export type Blend = 'none' | 'alpha' | 'add' | 'multiply';

/** What the person set in one pass. Whatever is absent is automatic. */
export type Settings = {
  values: Record<string, number[]>;
  /** By path: an automatic value, or 'manual'. */
  sources: Record<string, AutoId | 'manual'>;
  timeline?: Timeline;
  rowVectors?: boolean;
  geometry?: Geometry;
  model?: AssetRef;
  inputs: Record<string, string>;
  textures: Record<string, TextureSource & { flip?: boolean }>;
  samplers: Record<string, SamplerChoice>;
  buffers: Record<string, { length?: number; fill?: BufferFill; from?: string }>;
  convention?: Convention;
  /** 'deep' draws in all the images of the previous pass and keeps its depth, like the objects of one scene. */
  output?: 'new' | 'over' | 'deep';
  depth?: boolean; cull?: GPUCullMode; blend?: Blend; topology?: GPUPrimitiveTopology;
  vertices?: number; instances?: number; scale?: number; dispatch?: [number, number, number];
  /** Indirect draw: the buffer of a pass where the graphics card finds how many vertices and instances to draw. */
  indirect?: { key: string; label: string };
};
export const emptySettings = (): Settings => ({ values: {}, sources: {}, inputs: {}, textures: {}, samplers: {}, buffers: {} });

export type StageInfo = { name: string; stage: string; inputs: { name: string; label: string; semantic?: string }[] };
export type PassItem = { key: string; name: string; style?: string; stages: StageInfo[]; hints: Record<string, Hint>; module: Module; settings: Settings; mesh: Mesh | null };

export type InputPlan = { param: Param; label: string; semantic?: string; type: WType; source: string };
export type BufferPlan = { global: Extract<Global, { kind: 'storage' }>; stride: number; offset: number; length: number; fixed: boolean; fill: BufferFill; from: string | null };
export type BonesPlan = { global: string; label: string; offset: number; stride: number; length: number; cols: number; rows: number };
export type Plan = {
  item: PassItem; index: number;
  vertex?: Module['entries'][number]; fragment?: Module['entries'][number]; compute?: Module['entries'][number];
  /** Lists of matrices that follow the bones of the model. With them the shader moves the vertices itself. */
  bones: BonesPlan[];
  convention: Convention; geometry: Geometry; inputs: InputPlan[]; leaves: Map<string, Leaf[]>; rowVectors: boolean;
  textures: Map<string, TextureSource & { flip?: boolean }>; buffers: BufferPlan[];
  over: boolean; deep: boolean; depth: boolean; vertices: number; instances: number; scale: number;
  indirect: { key: string; label: string } | null;
  /** The pass leaves an image that the next ones can read. */
  image: boolean;
};

const SKY = /sky|env(ironment|map|$|_)|hdri|irradian|cubemap|reflection/i;
const SCREEN = /source|screen|scene|input|previous|prev|main|buffer|pass|frame|image|sprite|backbuffer/i;

/** `ORM` is occlusion, roughness and metal in one image. `ColorMap` has those letters too, and it is the color. */
export function channelFor(name: string, materials: Material[]): string | null {
  const wanted = /norm|bump/i.test(name) ? 'Normal' : /rough|metal|(?<!col)orm/i.test(name) ? 'MetallicRoughness' : /occl|ao\b/i.test(name) ? 'Occlusion' : /emis|glow/i.test(name) ? 'Emissive' : 'BaseColor';
  return materials.some((m) => wanted in m.images) ? wanted : null;
}

/** A storage buffer that can hold a model: a struct with a position. */
const holdsVertices = (t: WType) => t.kind === 'struct' && t.members.some((m) => /pos|vert/i.test(m.name) && m.type.kind === 'vec' && m.type.n >= 3);

export function conventionFor(style?: string): Convention {
  return style === 'glsl' ? 'opengl' : style === 'spirv' || style === 'vulkan' ? 'vulkan' : 'direct3d';
}

/** The model as this pass reads it. */
export function meshOf({ item: { mesh }, bones }: { item: PassItem; bones: BonesPlan[] }): Mesh | null {
  if (!bones.length || !mesh) return mesh;
  return mesh.rig?.still ?? (mesh.attributes.has('WEIGHTS_0') ? mesh : oneBone(mesh));
}
/** For a shader that moves bones and a model that has none: every vertex follows the first matrix, which does not move. */
function oneBone(mesh: Mesh): Mesh {
  let m = whole.get(mesh);
  if (!m) {
    const weights = new Float32Array(mesh.vertices * 4).map((_, i) => (i % 4 ? 0 : 1));
    whole.set(mesh, (m = { ...mesh, id: `${mesh.id}#bone`, attributes: new Map([...mesh.attributes, ['JOINTS_0', { size: 4, data: new Float32Array(mesh.vertices * 4) }], ['WEIGHTS_0', { size: 4, data: weights }]]) }));
  }
  return m;
}
const whole = new WeakMap<Mesh, Mesh>();

const BONES = /bone|joint|skin|palette/i;
/** `Bones`, `JointMatrices`...: an array of matrices in a uniform, alone or inside a struct, or a whole storage buffer. */
function bonesIn(globals: Global[]): BonesPlan[] {
  return globals.flatMap((g) => {
    if (g.kind !== 'uniform' && g.kind !== 'storage') return [];
    const lists = g.type.kind === 'struct' ? g.type.members.map((m) => ({ label: m.name, type: m.type, offset: m.offset })) : [{ label: g.label, type: g.type, offset: 0 }];
    return lists.flatMap(({ label, type, offset }) => {
      const of = type.kind === 'array' ? type.of : null;
      if (type.kind !== 'array' || of?.kind !== 'mat' || Math.max(of.cols, of.rows) < 4 || Math.min(of.cols, of.rows) < 3 || !(BONES.test(label) || BONES.test(g.label))) return [];
      return [{ global: g.name, label, offset, stride: type.stride, length: type.length ?? 0, cols: of.cols, rows: of.rows }];
    });
  });
}

/** `environment`: the project has an HDRI, so the shaders that read a cube or a sky get it. */
export function resolve(items: PassItem[], environment = false): Plan[] {
  const plans: Plan[] = [];
  items.forEach((item, index) => {
    const { module, settings: s } = item, find = (stage: string) => module.entries.find((e) => e.stage === stage);
    const vertex = find('vertex'), fragment = find('fragment'), compute = find('compute');
    const storages = module.globals.filter((g) => g.kind === 'storage');
    const info = item.stages.find((x) => x.stage === 'Vertex')?.inputs ?? [];
    const before = plans.filter((p) => p.image).at(-1);

    // Vertex inputs: from a buffer that a compute shader fills, or from the model.
    const params = (vertex?.params ?? []).filter((p) => p.location !== undefined);
    const inputs: InputPlan[] = params.map((param) => {
      const known = info.find((i) => i.name === param.name || i.name + '_' === param.name) ?? info.find((i) => param.name.startsWith(i.name));
      return { param, label: known?.label ?? param.name, semantic: known?.semantic, type: parseType(param.type, module.code)!, source: '' };
    });
    const names = inputs.map((i) => i.label.split('.').at(-1)!);
    const fed = names.length === 0 ? undefined : storages.find((g) => {
      const of = elements(g.type)?.of;
      return (g.writable || !holdsVertices(of!)) && of?.kind === 'struct' && names.every((n) => of.members.some((m) => m.name === n));
    }) ?? storages.find((g) => { const of = elements(g.type)?.of; return of?.kind === 'struct' && names.every((n) => of.members.some((m) => m.name === n)); });
    const chosenBuffer = Object.values(s.inputs).some((v) => v.startsWith('@'));
    const fromBuffer = (fed && s.geometry === undefined) || chosenBuffer || (fed && s.geometry === 'none');
    const seeds = storages.filter((g) => !g.writable && holdsVertices(elements(g.type)?.of ?? g.type));

    const leaves = new Map(module.globals.filter((g) => g.kind === 'uniform').map((g) => [g.name, leavesOf(g.type, g.type.kind === 'struct' ? '' : g.label, g.label)]));
    // The effects of YotsubaShader AI Studio: the rows of the matrix and, after them, controls from 0 to 1.
    for (const of of leaves.values()) if (of.some((l) => autoOf(l) === 'clip0')) for (const l of of) if (l.type.kind === 'scalar' && l.type.comp === 'f32') l.control = true;
    const bones = vertex ? bonesIn(module.globals.filter((g) => vertex.uses.has(g.name))) : [];
    for (const b of bones) { const own = leaves.get(b.global); if (own) leaves.set(b.global, own.filter((l) => l.offset < b.offset || l.offset >= b.offset + b.stride * b.length)); }
    const model = meshOf({ item, bones });
    const all = [...leaves.values()].flat(), matrices = all.filter((l) => l.type.kind === 'mat' && autoOf(l)), placed = all.some((l) => autoOf(l)?.startsWith('clip'));
    const needsMesh = inputs.length > 0 && !(fromBuffer && seeds.length === 0);
    const geometry: Geometry = !needsMesh ? 'none'
      : s.geometry && s.geometry !== 'none' ? (s.geometry === 'model' && !item.mesh ? 'sphere' : s.geometry)
      : s.model && item.mesh ? 'model' : matrices.length || placed || seeds.length || bones.length ? 'sphere' : 'quad';
    for (const [i, input] of inputs.entries()) {
      const size = input.type.kind === 'vec' ? input.type.n : 1;
      input.source = s.inputs[input.param.name] ?? (fromBuffer && fed ? `@${fed.name}.${names[i]}` : model ? matchAttribute(input, size, model) : '=0');
    }

    const meshVertices = item.mesh?.vertices ?? 0;
    const buffers: BufferPlan[] = storages.flatMap((global) => {
      const e = elements(global.type), own = s.buffers[global.label] ?? {};
      const shared = own.from === undefined
        ? [...plans].reverse().find((p) => p.buffers.some((b) => b.global.label === global.label && b.global.writable && b.stride === (e?.stride ?? 0)))?.item.key ?? null
        : own.from && plans.some((p) => p.item.key === own.from) ? own.from : null;
      const fill: BufferFill = own.fill ?? (seeds.includes(global) && !shared ? 'mesh' : 'zero');
      const seeded = seeds.length > 0 && meshVertices > 0 && e?.of.kind === 'struct' && holdsVertices(e.of);
      return [{ global, stride: e?.stride ?? 0, offset: e?.offset ?? 0, fixed: !e || e.length !== null, fill, from: shared,
        length: e?.length ?? own.length ?? (seeded ? meshVertices : bones.some((b) => b.global === global.name) ? item.mesh?.rig?.palette.length ?? 1 : 6000) }];
    });

    const convention = s.convention ?? conventionFor(item.style);
    const screen = !!fragment && (geometry === 'none' || geometry === 'quad') && !fromBuffer;
    const textures: Plan['textures'] = new Map();
    let usedPrevious = false;
    // An effect that reads two images, like a bloom, wants the blurred one and the scene as it was before the effects.
    const scene = plans.filter((p) => p.image && ![...p.textures.values()].some((t) => t.kind === 'previous' || t.kind === 'pass')).at(-1);
    for (const g of module.globals) {
      if (g.kind !== 'texture') continue;
      let source = s.textures[g.label];
      if (source?.kind === 'pass' && !items.some((i) => i.key === (source as { key: string }).key)) source = undefined as never;
      if (!source) {
        const channel = geometry === 'model' && item.mesh ? channelFor(g.label, item.mesh.materials) : null;
        if (environment && (g.texture.view === 'cube' || (g.texture.view === '2d' && SKY.test(g.label)))) source = { kind: 'environment' };
        else if (before && !usedPrevious && g.texture.view === '2d' && (screen || SCREEN.test(g.label))) source = { kind: 'previous' };
        else if (channel) source = { kind: 'model', channel };
        else if (screen && usedPrevious && scene && g.texture.view === '2d' && !/height|displace|noise|norm/i.test(g.label)) source = { kind: 'pass', key: scene.item.key };
        else source = { kind: 'builtin', id: /height|displace/i.test(g.label) ? 'red-brick-height' : (/noise/i.test(g.label) ? 'noise' : /norm/i.test(g.label) ? 'flat-normal' : 'grid') };
      }
      if (source.kind === 'previous') usedPrevious = true;
      textures.set(g.name, source);
    }

    plans.push({
      item, index, vertex, fragment, compute, bones, convention, geometry, inputs, leaves, textures, buffers,
      rowVectors: s.rowVectors ?? usesRowVectors(module.code, matrices.map((l) => l.name)),
      over: !!before && (s.output ? s.output !== 'new' : !usedPrevious && !(screen && !s.blend)),
      deep: s.output === 'deep',
      depth: s.depth ?? (s.output === 'deep' || (geometry !== 'none' && geometry !== 'quad')),
      indirect: s.indirect && [...plans, { item, buffers }].some((p) => p.item.key === s.indirect!.key && p.buffers.some((b) => b.global.label === s.indirect!.label)) ? s.indirect : null,
      vertices: s.vertices ?? 3, instances: s.instances ?? 1, scale: s.scale ?? 1,
      image: !!fragment || (!!compute && module.globals.some((g) => g.kind === 'image' && g.access !== 'read-only')),
    });
  });
  return plans;
}

/** A direction of the light that nobody set in this pass takes the one of the nearest pass before it where it was set. */
export function lightOf(plans: Plan[], plan: Plan, leaf: Leaf, settings = plan.item.settings): { leaf: Leaf; plan: Plan } | null {
  const own = (s: Settings, path: string) => !!(s.values[path] || s.sources[path] || s.timeline?.tracks[path]);
  if (!isDirection(leaf) || own(settings, leaf.path)) return null;
  for (let i = plans.findIndex((p) => p.item.key === plan.item.key) - 1; i >= 0; i--)
    for (const list of plans[i].leaves.values()) for (const l of list) if (l.name === leaf.name && own(plans[i].item.settings, l.path)) return { leaf: l, plan: plans[i] };
  return null;
}
