// Decides how each pass runs: what the person chose plus a sensible value for everything they did not. The renderer
// draws this and the inspector shows it, so what is on screen is always what the controls say.
import { matchAttribute, type Material, type Mesh, type Shape } from './mesh';
import { autoOf, leavesOf, usesRowVectors, type AutoId, type Hint, type Leaf } from './values';
import { elements, parseType, type Global, type Module, type Param, type WType } from './wgsl';

export type AssetRef = { id: string; name: string };
export type TextureSource =
  | { kind: 'previous' }
  | { kind: 'pass'; key: string; target?: number }
  | { kind: 'asset'; asset: AssetRef }
  | { kind: 'builtin'; id: string }
  | { kind: 'model'; channel: string };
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
  rowVectors?: boolean;
  geometry?: Geometry;
  model?: AssetRef;
  inputs: Record<string, string>;
  textures: Record<string, TextureSource & { flip?: boolean }>;
  samplers: Record<string, SamplerChoice>;
  buffers: Record<string, { length?: number; fill?: BufferFill; from?: string }>;
  convention?: Convention;
  output?: 'new' | 'over';
  depth?: boolean; cull?: GPUCullMode; blend?: Blend; topology?: GPUPrimitiveTopology;
  vertices?: number; instances?: number; scale?: number; dispatch?: [number, number, number];
};
export const emptySettings = (): Settings => ({ values: {}, sources: {}, inputs: {}, textures: {}, samplers: {}, buffers: {} });

export type StageInfo = { name: string; stage: string; inputs: { name: string; label: string; semantic?: string }[] };
export type PassItem = { key: string; name: string; style?: string; stages: StageInfo[]; hints: Record<string, Hint>; module: Module; settings: Settings; mesh: Mesh | null };

export type InputPlan = { param: Param; label: string; semantic?: string; type: WType; source: string };
export type BufferPlan = { global: Extract<Global, { kind: 'storage' }>; stride: number; offset: number; length: number; fixed: boolean; fill: BufferFill; from: string | null };
export type Plan = {
  item: PassItem; index: number;
  vertex?: Module['entries'][number]; fragment?: Module['entries'][number]; compute?: Module['entries'][number];
  convention: Convention; geometry: Geometry; inputs: InputPlan[]; leaves: Map<string, Leaf[]>; rowVectors: boolean;
  textures: Map<string, TextureSource & { flip?: boolean }>; buffers: BufferPlan[];
  over: boolean; depth: boolean; vertices: number; instances: number; scale: number;
  /** The pass leaves an image that the next ones can read. */
  image: boolean;
};

const SCREEN = /source|screen|scene|input|previous|prev|main|buffer|pass|frame|image|sprite|backbuffer/i;

export function channelFor(name: string, materials: Material[]): string | null {
  const wanted = /norm|bump/i.test(name) ? 'Normal' : /rough|metal|orm/i.test(name) ? 'MetallicRoughness' : /occl|ao\b/i.test(name) ? 'Occlusion' : /emis|glow/i.test(name) ? 'Emissive' : 'BaseColor';
  return materials.some((m) => wanted in m.images) ? wanted : null;
}

/** A storage buffer that can hold a model: a struct with a position. */
const holdsVertices = (t: WType) => t.kind === 'struct' && t.members.some((m) => /pos|vert/i.test(m.name) && m.type.kind === 'vec' && m.type.n >= 3);

export function conventionFor(style?: string): Convention {
  return style === 'glsl' ? 'opengl' : style === 'spirv' || style === 'vulkan' ? 'vulkan' : 'direct3d';
}

export function resolve(items: PassItem[]): Plan[] {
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
    const all = [...leaves.values()].flat(), matrices = all.filter((l) => l.type.kind === 'mat' && autoOf(l)), placed = all.some((l) => autoOf(l)?.startsWith('clip'));
    const needsMesh = inputs.length > 0 && !(fromBuffer && seeds.length === 0);
    const geometry: Geometry = !needsMesh ? 'none'
      : s.geometry && s.geometry !== 'none' ? (s.geometry === 'model' && !item.mesh ? 'sphere' : s.geometry)
      : s.model && item.mesh ? 'model' : matrices.length || placed || seeds.length ? 'sphere' : 'quad';
    for (const [i, input] of inputs.entries()) {
      const size = input.type.kind === 'vec' ? input.type.n : 1;
      input.source = s.inputs[input.param.name] ?? (fromBuffer && fed ? `@${fed.name}.${names[i]}` : item.mesh ? matchAttribute(input, size, item.mesh) : '=0');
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
        length: e?.length ?? own.length ?? (seeded ? meshVertices : 6000) }];
    });

    const convention = s.convention ?? conventionFor(item.style);
    const screen = !!fragment && (geometry === 'none' || geometry === 'quad') && !fromBuffer;
    const textures: Plan['textures'] = new Map();
    let usedPrevious = false;
    for (const g of module.globals) {
      if (g.kind !== 'texture') continue;
      let source = s.textures[g.label];
      if (source?.kind === 'pass' && !items.some((i) => i.key === (source as { key: string }).key)) source = undefined as never;
      if (!source) {
        const channel = geometry === 'model' && item.mesh ? channelFor(g.label, item.mesh.materials) : null;
        if (before && !usedPrevious && g.texture.view === '2d' && (screen || SCREEN.test(g.label))) source = { kind: 'previous' };
        else if (channel) source = { kind: 'model', channel };
        else source = { kind: 'builtin', id: /height|displace/i.test(g.label) ? 'red-brick-height' : (/noise/i.test(g.label) ? 'noise' : /norm/i.test(g.label) ? 'flat-normal' : 'grid') };
      }
      if (source.kind === 'previous') usedPrevious = true;
      textures.set(g.name, source);
    }

    plans.push({
      item, index, vertex, fragment, compute, convention, geometry, inputs, leaves, textures, buffers,
      rowVectors: s.rowVectors ?? usesRowVectors(module.code, matrices.map((l) => l.name)),
      over: !!before && (s.output ? s.output === 'over' : !usedPrevious && !(screen && !s.blend)),
      depth: s.depth ?? (geometry !== 'none' && geometry !== 'quad'),
      vertices: s.vertices ?? 3, instances: s.instances ?? 1, scale: s.scale ?? 1,
      image: !!fragment || (!!compute && module.globals.some((g) => g.kind === 'image' && g.access !== 'read-only')),
    });
  });
  return plans;
}
