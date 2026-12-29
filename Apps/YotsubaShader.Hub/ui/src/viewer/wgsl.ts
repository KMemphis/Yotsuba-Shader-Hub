// Reads what a shader declares from the WGSL the compiler produces: the globals with their memory layout, the entry
// points with their parameters, and which globals each entry point uses.

export type Scalar = 'f32' | 'i32' | 'u32';
export type WType =
  | { kind: 'scalar'; comp: Scalar }
  | { kind: 'vec'; n: number; comp: Scalar }
  | { kind: 'mat'; cols: number; rows: number }
  | { kind: 'array'; of: WType; length: number | null; stride: number }
  | { kind: 'struct'; name: string; members: Member[] };
export type Member = { name: string; type: WType; offset: number };

export type TextureInfo = { view: GPUTextureViewDimension; sample: GPUTextureSampleType; multisampled: boolean };
export type Global = { name: string; label: string; binding: number } & (
  | { kind: 'uniform'; type: WType; size: number }
  | { kind: 'storage'; type: WType; size: number; writable: boolean }
  | { kind: 'texture'; texture: TextureInfo }
  | { kind: 'image'; view: GPUTextureViewDimension; format: GPUTextureFormat; access: GPUStorageTextureAccess }
  | { kind: 'sampler'; comparison: boolean }
);
export type Param = { name: string; location?: number; builtin?: string; type: string };
export type Entry = { name: string; stage: 'vertex' | 'fragment' | 'compute'; params: Param[]; outputs: Param[]; uses: Set<string>; workgroup: [number, number, number] };
export type Module = { code: string; globals: Global[]; entries: Entry[] };

const up = (n: number, a: number) => Math.ceil(n / a) * a;
const SHORT: Record<string, Scalar> = { f: 'f32', i: 'i32', u: 'u32' };

// naga appends `_` to a name that ends in a digit, so that its own numbering cannot collide with it.
export const clean = (name: string) => name.replace(/(\d)_$/, '$1');

export function measure(t: WType): { size: number; align: number } {
  switch (t.kind) {
    case 'scalar': return { size: 4, align: 4 };
    case 'vec': return { size: t.n * 4, align: t.n === 2 ? 8 : 16 };
    case 'mat': { const col = t.rows === 2 ? 8 : 16; return { size: col * t.cols, align: col }; }
    case 'array': return { size: t.stride * (t.length ?? 0), align: measure(t.of).align };
    case 'struct': {
      let size = 0, align = 4;
      for (const m of t.members) { const s = measure(m.type); size = m.offset + s.size; align = Math.max(align, s.align); }
      return { size: up(size, align), align };
    }
  }
}

/** Splits at the commas that are not inside `<...>` or `(...)`. */
function split(text: string): string[] {
  const out: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '<' || c === '(') depth++;
    else if (c === '>' || c === ')') depth--;
    else if (c === ',' && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
  }
  out.push(text.slice(from));
  return out.map((f) => f.trim()).filter(Boolean);
}

const structBody = (code: string, name: string) => code.match(new RegExp(`\\bstruct\\s+${name}\\s*\\{([^}]*)\\}`))?.[1];

export function parseType(text: string, code: string): WType | null {
  const t = text.replace(/\s+/g, '');
  if (t === 'f32' || t === 'i32' || t === 'u32') return { kind: 'scalar', comp: t };
  let m = t.match(/^atomic<(i32|u32)>$/);
  if (m) return { kind: 'scalar', comp: m[1] as Scalar };
  m = t.match(/^vec([234])(?:<(f32|i32|u32)>|([fiu]))$/);
  if (m) return { kind: 'vec', n: +m[1], comp: (m[2] as Scalar) ?? SHORT[m[3]] };
  m = t.match(/^mat([234])x([234])(?:<f32>|f)$/);
  if (m) return { kind: 'mat', cols: +m[1], rows: +m[2] };
  if (t.startsWith('array<')) {
    const [of, length] = split(t.slice(6, -1));
    const type = parseType(of, code);
    if (!type) return null;
    const s = measure(type);
    return { kind: 'array', of: type, length: length ? parseInt(length) : null, stride: up(s.size, s.align) };
  }
  const body = /^\w+$/.test(t) ? structBody(code, t) : undefined;
  if (body === undefined) return null;
  const members: Member[] = [];
  let offset = 0;
  for (const f of split(body)) {
    const field = f.match(/^((?:@\w+(?:\([^)]*\))?\s*)*)(\w+)\s*:\s*([\s\S]+)$/);
    const type = field && parseType(field[3], code);
    if (!field || !type) return null;
    const s = measure(type);
    offset = up(offset, +(field[1].match(/@align\((\d+)/)?.[1] ?? s.align));
    members.push({ name: clean(field[2]), type, offset });
    offset += +(field[1].match(/@size\((\d+)/)?.[1] ?? s.size);
  }
  return { kind: 'struct', name: t, members };
}

function parseParams(text: string, code: string): Param[] {
  return split(text).flatMap((p) => {
    const m = p.match(/^((?:@\w+(?:\([^)]*\))?\s*)*)(\w+)\s*:\s*([\s\S]+)$/);
    if (!m) return [];
    const location = m[1].match(/@location\((\d+)\)/)?.[1], builtin = m[1].match(/@builtin\((\w+)/)?.[1];
    if (location === undefined && !builtin) { const body = structBody(code, m[3].trim()); return body === undefined ? [] : parseParams(body, code); }
    return [{ name: m[2], location: location === undefined ? undefined : +location, builtin, type: m[3].replace(/\s+/g, '') }];
  });
}

/** Body of every function, by name. */
function functions(code: string): Map<string, { head: string; name: string; params: string; result: string; body: string }> {
  const out = new Map<string, { head: string; name: string; params: string; result: string; body: string }>();
  const re = /((?:@\w+(?:\([^)]*\))?\s*)*)\bfn\s+(\w+)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    let i = re.lastIndex, depth = 1;
    while (i < code.length && depth > 0) { if (code[i] === '(') depth++; else if (code[i] === ')') depth--; i++; }
    const params = code.slice(re.lastIndex, i - 1), open = code.indexOf('{', i);
    if (open < 0) break;
    let end = open + 1; depth = 1;
    while (end < code.length && depth > 0) { if (code[end] === '{') depth++; else if (code[end] === '}') depth--; end++; }
    out.set(m[2], { head: m[1], name: m[2], params, result: code.slice(i, open).replace('->', '').trim(), body: code.slice(open, end) });
    re.lastIndex = end;
  }
  return out;
}

const GLOBAL = /@group\((\d+)\)\s*@binding\((\d+)\)\s*var\s*(?:<([^>]*)>)?\s*(\w+)\s*:\s*([^;]+);/g;
const VIEWS: Record<string, GPUTextureViewDimension> = { '1d': '1d', '2d': '2d', '2d_array': '2d-array', '3d': '3d', cube: 'cube', cube_array: 'cube-array' };

export function parseModule(source: string): Module {
  const globals: Global[] = [];
  // Every resource goes to group 0 with a number of its own: WebGPU allows only four groups.
  const code = source.replace(GLOBAL, (_all, _g, _b, space: string | undefined, name: string, typeText: string) => {
    const binding = globals.length, base = { name, label: clean(name), binding };
    const t = typeText.replace(/\s+/g, '');
    let m: RegExpMatchArray | null;
    if (space?.startsWith('uniform') || space?.startsWith('storage')) {
      const type = parseType(t, source);
      if (!type) throw new Error(`The preview cannot read the type ${typeText.trim()} of ${base.label}.`);
      const size = Math.max(16, up(measure(type).size, 16));
      globals.push(space.startsWith('uniform') ? { ...base, kind: 'uniform', type, size } : { ...base, kind: 'storage', type, size, writable: /write/.test(space) });
    } else if (t === 'sampler' || t === 'sampler_comparison') globals.push({ ...base, kind: 'sampler', comparison: t !== 'sampler' });
    else if ((m = t.match(/^texture_storage_(\w+)<(\w+),(\w+)>$/)))
      globals.push({ ...base, kind: 'image', view: VIEWS[m[1]], format: m[2] as GPUTextureFormat, access: m[3] === 'write' ? 'write-only' : m[3] === 'read' ? 'read-only' : 'read-write' });
    else if ((m = t.match(/^texture_(depth_)?(multisampled_)?(\w+?)(?:<(\w+)>)?$/)))
      globals.push({ ...base, kind: 'texture', texture: { view: VIEWS[m[3]] ?? '2d', sample: m[1] ? 'depth' : m[4] === 'i32' ? 'sint' : m[4] === 'u32' ? 'uint' : 'float', multisampled: !!m[2] } });
    else throw new Error(`The preview does not support ${typeText.trim()} (${base.label}).`);
    return `@group(0) @binding(${binding}) var${space ? `<${space}>` : ''} ${name}: ${typeText};`;
  });

  const fns = functions(code), names = new Set(globals.map((g) => g.name));
  const words = new Map([...fns].map(([n, f]) => [n, new Set(f.body.match(/[A-Za-z_]\w*/g) ?? [])]));
  const entries: Entry[] = [];
  for (const f of fns.values()) {
    const stage = f.head.match(/@(vertex|fragment|compute)/)?.[1] as Entry['stage'] | undefined;
    if (!stage) continue;
    const uses = new Set<string>(), seen = new Set<string>(), pending = [f.name];
    while (pending.length) {
      const n = pending.pop()!;
      if (seen.has(n)) continue;
      seen.add(n);
      for (const w of words.get(n) ?? []) { if (names.has(w)) uses.add(w); if (fns.has(w)) pending.push(w); }
    }
    const size = f.head.match(/@workgroup_size\(([^)]*)\)/)?.[1].split(',').map((n) => parseInt(n)) ?? [];
    const result = f.result && !/^@|^\w+<|^vec|^f32/.test(f.result) ? `r: ${f.result}` : f.result.replace(/^((?:@\w+(?:\([^)]*\))?\s*)+)/, '$1 r: ');
    entries.push({ name: f.name, stage, params: parseParams(f.params, code), outputs: parseParams(result, code), uses, workgroup: [size[0] || 1, size[1] || 1, size[2] || 1] });
  }
  return { code, globals, entries };
}

/**
 * naga turns the Vulkan clip space (y down) of the SPIR-V into the one of WebGPU by negating y at the end of the vertex
 * shader. Direct3D and Metal do not do that with this same shader, so to look like them that line goes away.
 */
export const withoutFlip = (code: string) =>
  code.replace(/let (\w+) = ([\w.]+)\.y;\s*\2\.y = -\(\1\);/g, '');

/** Element of an array buffer: `Data[]`, or a struct whose last member is the array. */
export function elements(t: WType): { of: WType; stride: number; offset: number; length: number | null } | null {
  if (t.kind === 'array') return { of: t.of, stride: t.stride, offset: 0, length: t.length };
  const last = t.kind === 'struct' ? t.members[t.members.length - 1] : undefined;
  return last?.type.kind === 'array' ? { of: last.type.of, stride: last.type.stride, offset: last.offset, length: last.type.length } : null;
}
