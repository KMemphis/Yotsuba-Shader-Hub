// What a shader declares, read from the WGSL the compiler produces: the uniform members (with WGSL layout offsets),
// the textures and the samplers. The preview fills the buffer from this, and the inspector builds one control per value.

export type Scalar = 'f32' | 'i32' | 'u32';
export type WType =
  | { kind: 'scalar'; comp: Scalar }
  | { kind: 'vec'; n: number; comp: Scalar }
  | { kind: 'mat'; cols: number; rows: number }
  | { kind: 'array'; of: WType; length: number; stride: number }
  | { kind: 'struct'; members: { name: string; type: WType; offset: number }[] };

/** One editable value: a scalar, vector or matrix somewhere inside the uniform buffer. */
export type Leaf = { path: string; name: string; type: Exclude<WType, { kind: 'array' | 'struct' }>; offset: number };
export type Resource = { group: number; binding: number; name: string; kind: 'texture' | 'sampler' };
export type Layout = { group: number; binding: number; size: number; leaves: Leaf[] };
export type Hint = { min?: number; max?: number; step?: number; color?: boolean };

const up = (n: number, a: number) => Math.ceil(n / a) * a;
const SHORT: Record<string, Scalar> = { f: 'f32', i: 'i32', u: 'u32' };

function measure(t: WType): { size: number; align: number } {
  switch (t.kind) {
    case 'scalar': return { size: 4, align: 4 };
    case 'vec': return { size: t.n * 4, align: t.n === 2 ? 8 : 16 };
    case 'mat': { const col = t.rows === 2 ? 8 : 16; return { size: col * t.cols, align: col }; }
    case 'array': return { size: t.stride * t.length, align: measure(t.of).align };
    case 'struct': {
      let size = 0, align = 4;
      for (const m of t.members) { const s = measure(m.type); size = m.offset + s.size; align = Math.max(align, s.align); }
      return { size: up(size, align), align };
    }
  }
}

/** Splits at the commas that are not inside `<...>`. */
function fields(body: string): string[] {
  const out: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '<') depth++;
    else if (body[i] === '>') depth--;
    else if (body[i] === ',' && depth === 0) { out.push(body.slice(from, i)); from = i + 1; }
  }
  out.push(body.slice(from));
  return out.map((f) => f.trim()).filter(Boolean);
}

function parseType(text: string, wgsl: string): WType | null {
  const t = text.replace(/\s+/g, '');
  if (t === 'f32' || t === 'i32' || t === 'u32') return { kind: 'scalar', comp: t };
  let m = t.match(/^vec([234])(?:<(f32|i32|u32)>|([fiu]))$/);
  if (m) return { kind: 'vec', n: +m[1], comp: (m[2] as Scalar) ?? SHORT[m[3]] };
  m = t.match(/^mat([234])x([234])(?:<f32>|f)$/);
  if (m) return { kind: 'mat', cols: +m[1], rows: +m[2] };
  m = t.match(/^array<(.+),(\d+)u?>$/);
  if (m) {
    const of = parseType(m[1], wgsl);
    if (!of) return null;
    const s = measure(of);
    return { kind: 'array', of, length: +m[2], stride: up(s.size, s.align) };
  }
  const body = wgsl.match(new RegExp(`struct\\s+${t}\\s*\\{([^}]*)\\}`))?.[1];
  if (body === undefined) return null;
  const members: { name: string; type: WType; offset: number }[] = [];
  let offset = 0;
  for (const f of fields(body)) {
    const field = f.match(/^(?:@\w+(?:\([^)]*\))?\s*)*(\w+)\s*:\s*([\s\S]+)$/);
    const type = field && parseType(field[2], wgsl);
    if (!field || !type) return null;
    const s = measure(type);
    offset = up(offset, s.align);
    members.push({ name: field[1], type, offset });
    offset += s.size;
  }
  return { kind: 'struct', members };
}

// naga appends `_` to a name that ends in a digit, so that its own numbering cannot collide with it.
const clean = (name: string) => name.replace(/(\d)_$/, '$1');

function leavesOf(t: WType, path: string, name: string, offset: number, out: Leaf[]) {
  if (t.kind === 'struct') for (const m of t.members) leavesOf(m.type, path ? `${path}.${clean(m.name)}` : clean(m.name), clean(m.name), offset + m.offset, out);
  else if (t.kind === 'array') for (let i = 0; i < Math.min(t.length, 32); i++) leavesOf(t.of, `${path}[${i}]`, name, offset + i * t.stride, out);
  else out.push({ path, name, type: t, offset });
}

/** Finds the uniform struct the shader reads and lists the values in it. */
export function readLayout(wgsl: string): { layout: Layout | null; error?: string } {
  const globals = [...wgsl.matchAll(/@group\(\d+\)\s*@binding\(\d+\)\s*var<(\w+)[^>]*>\s+\w+\s*:\s*([^;]+);/g)];
  const unsupported = globals.find((m) => m[1] !== 'uniform');
  if (unsupported) return { layout: null, error: `The shader uses ${unsupported[2].trim()}, and storage buffers are not available in the live preview yet.` };
  if (globals.length > 1) return { layout: null, error: 'The live preview supports one uniform struct. Put all the values in the same one.' };
  const decl = wgsl.match(/@group\((\d+)\)\s*@binding\((\d+)\)\s*var<uniform>\s+(\w+)\s*:\s*([^;]+);/);
  if (!decl) return { layout: null };
  const type = parseType(decl[4], wgsl);
  if (!type) return { layout: null, error: `The live preview cannot read the type ${decl[4].trim()}.` };
  const leaves: Leaf[] = [];
  leavesOf(type, type.kind === 'struct' ? '' : decl[3], decl[3], 0, leaves);
  return { layout: { group: +decl[1], binding: +decl[2], size: up(Math.max(16, measure(type).size), 16), leaves } };
}

/** Textures and samplers declared at module level: `var Name: texture_2d<f32>;` and `var Name: sampler;`. */
export function readResources(wgsl: string): Resource[] {
  return [...wgsl.matchAll(/@group\((\d+)\)\s*@binding\((\d+)\)\s*var\s+(\w+)\s*:\s*([\w<>, ]+?)\s*;/g)]
    .map((m) => ({ group: +m[1], binding: +m[2], name: m[3], kind: m[4] === 'sampler' ? 'sampler' : 'texture' }));
}

/** `// ui: 0..2`, `// ui: 0..1 step 0.01` or `// ui: color` after a field in the C# source. */
export function parseHints(source: string): Record<string, Hint> {
  const out: Record<string, Hint> = {};
  for (const m of source.matchAll(/public\s+[^;=/]+?\s+(\w+)\s*;[ \t]*\/\/[ \t]*ui:[ \t]*([^\r\n]+)/g)) {
    const h: Hint = {};
    if (/\bcolor\b/i.test(m[2])) h.color = true;
    const range = /(-?\d*\.?\d+)\s*\.\.\s*(-?\d*\.?\d+)/.exec(m[2]);
    if (range) { h.min = parseFloat(range[1]); h.max = parseFloat(range[2]); }
    const step = /step\s+(\d*\.?\d+)/.exec(m[2]);
    if (step) h.step = parseFloat(step[1]);
    out[m[1]] = h;
  }
  return out;
}

/** Values the preview fills by itself, matched by member name and type. Each one can also be set by hand. */
export const AUTO: Record<string, string> = {
  time: 'seconds since the start', resolution: 'size of the preview in pixels',
  mouse: 'pointer in pixels, and where it was last pressed', frame: 'frame number',
};
export function autoName(leaf: Leaf): string | null {
  const k = leaf.name.toLowerCase(), t = leaf.type;
  if (leaf.path !== leaf.name) return null;
  if (k === 'time' && t.kind === 'scalar' && t.comp === 'f32') return k;
  if (k === 'frame' && t.kind === 'scalar') return k;
  if ((k === 'resolution' || k === 'mouse') && t.kind === 'vec') return k;
  return null;
}

const COLORISH = /color|colour|tint|albedo|diffuse/i;
const ONEISH = /scale|intensity|speed|strength|amount|size|zoom|mix|opacity|brightness|power/i;

export const isColor = (leaf: Leaf, hint?: Hint) =>
  leaf.type.kind === 'vec' && leaf.type.n >= 3 && leaf.type.comp === 'f32' && (!!hint?.color || COLORISH.test(leaf.name));

/** What a value holds before anyone touches it. */
export function defaultValue(leaf: Leaf): number[] {
  const t = leaf.type;
  if (t.kind === 'mat') return Array.from({ length: t.cols * t.rows }, (_, i) => (Math.floor(i / t.rows) === i % t.rows ? 1 : 0));
  // The camera of the examples that take one from the host, as in the site's playground.
  if (leaf.name.toLowerCase() === 'cameraposition' && t.kind === 'vec') return [0, 2, 0, 0].slice(0, t.n);
  const one = COLORISH.test(leaf.name) || (t.comp === 'f32' && ONEISH.test(leaf.name)) ? 1 : 0;
  return Array.from({ length: t.kind === 'vec' ? t.n : 1 }, () => one);
}

/** Images that ship with the Hub. */
export const IMAGES = [
  { id: 'marble', label: 'Marble' },
  { id: 'red-brick', label: 'Red brick (colour)' },
  { id: 'red-brick-height', label: 'Red brick (height map)' },
];
export const imageUrl = (id: string) => `/shaders/tex/${id}.webp`;
/** The image each example expects, by variable name (the same pairing the site playground uses). */
export const defaultImage = (name: string) =>
  ({ albedo: 'red-brick', height: 'red-brick-height', tiles: 'marble' })[name.toLowerCase()] ?? 'marble';

export type ImageChoice = { id: string; url: string; label?: string };
export type SamplerSettings = { filter: 'linear' | 'nearest'; wrap: 'repeat' | 'clamp-to-edge' | 'mirror-repeat' };
/** Everything the person set in the inspector. What is absent keeps its default. */
export type Settings = {
  values: Record<string, number[]>;
  manual: string[];
  images: Record<string, ImageChoice>;
  samplers: Record<string, SamplerSettings>;
};
export const emptySettings = (): Settings => ({ values: {}, manual: [], images: {}, samplers: {} });
