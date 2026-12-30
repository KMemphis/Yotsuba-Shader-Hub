import { invert, multiply, transpose, type Mat4, type Vec3 } from './math';
import type { Sound } from './live';
import { trackAt, type Timeline } from './tracks';
import type { WType } from './wgsl';

export type Hint = { min?: number; max?: number; step?: number; color?: boolean; default?: number[]; text?: string };
/** One editable value: a scalar, vector or matrix somewhere inside a uniform buffer. */
export type Leaf = { path: string; name: string; type: Exclude<WType, { kind: 'array' | 'struct' }>; offset: number; /** An effect control that goes from 0 to 1: it starts in the middle. */ control?: boolean };

export type FrameInfo = {
  time: number; delta: number; frame: number; width: number; height: number;
  /** x, y, and where the button was last pressed; in pixels from the top left. */
  mouse: [number, number, number, number];
  model: Mat4; view: Mat4; projection: Mat4; eye: Vec3;
  /** View × projection of the frame before, without its jitter. */
  before: Mat4;
  /** How far the camera is moved in this frame, in clip space. It is less than one pixel, and 0 when no pass asks for it. */
  jitter: [number, number];
  sound: Sound;
};

export function leavesOf(t: WType, path: string, name = path, offset = 0, out: Leaf[] = []): Leaf[] {
  if (t.kind === 'struct') for (const m of t.members) leavesOf(m.type, path ? `${path}.${m.name}` : m.name, m.name, offset + m.offset, out);
  else if (t.kind === 'array') for (let i = 0; i < Math.min(t.length ?? 0, 64); i++) leavesOf(t.of, `${path}[${i}]`, `${name}[${i}]`, offset + i * t.stride, out);
  else out.push({ path, name, type: t, offset });
  return out;
}

export type AutoId = 'time' | 'delta' | 'frame' | 'resolution' | 'texel' | 'aspect' | 'mouse' | 'mouse01' | 'model' | 'view' | 'projection'
  | 'viewProjection' | 'modelView' | 'mvp' | 'inverseModel' | 'inverseView' | 'inverseProjection' | 'inverseViewProjection' | 'previousViewProjection' | 'jitter' | 'normal' | 'eye' | 'phase' | 'bass' | 'middle' | 'treble' | 'volume' | `clip${Row}` | `world${Row}`;
type Row = 0 | 1 | 2 | 3;

type Auto = { id: AutoId; label: string; fits: (t: Leaf['type']) => boolean; names: string[] };
const number = (t: Leaf['type']) => t.kind === 'scalar', real = (t: Leaf['type']) => t.kind === 'scalar' && t.comp === 'f32';
const vector = (min: number) => (t: Leaf['type']) => t.kind === 'vec' && t.n >= min;
const matrix = (t: Leaf['type']) => t.kind === 'mat' && t.cols === 4 && t.rows === 4;

const rows = (names: string[], i: number) => names.flatMap((n) => [`${n}${'xyzw'[i]}`, `${n}${i}`, `${n}row${i}`]);
const row = (m: Mat4, i: number) => [m[i], m[i + 4], m[i + 8], m[i + 12]];

/** Values the preview fills by itself, matched by name and type. Any of them can also be set by hand. */
export const AUTO: Auto[] = [
  { id: 'time', label: 'Time (seconds)', fits: real, names: ['time', 'globaltime', 'elapsedtime', 'totaltime', 'seconds'] },
  { id: 'phase', label: 'Loop, 0 to 1 in 3 s', fits: real, names: ['phase', 'loop', 'cycle'] },
  { id: 'delta', label: 'Frame duration', fits: real, names: ['deltatime', 'delta', 'dt', 'timedelta'] },
  { id: 'frame', label: 'Frame number', fits: number, names: ['frame', 'framecount', 'frameindex', 'framenumber'] },
  { id: 'aspect', label: 'Aspect ratio', fits: real, names: ['aspect', 'aspectratio'] },
  { id: 'resolution', label: 'Resolution (pixels)', fits: vector(2), names: ['resolution', 'screensize', 'viewportsize', 'viewport', 'screenresolution', 'targetsize', 'rendersize'] },
  { id: 'texel', label: 'Pixel size (1 / resolution)', fits: vector(2), names: ['texelsize', 'pixelsize', 'invresolution', 'inverseresolution', 'invscreensize'] },
  { id: 'mouse', label: 'Mouse (pixels)', fits: vector(2), names: ['mouse', 'mouseposition', 'mousepos', 'cursor', 'pointer'] },
  { id: 'mouse01', label: 'Mouse (0 to 1)', fits: vector(2), names: ['mouseuv', 'mousenormalized'] },
  { id: 'eye', label: 'Camera position', fits: vector(3), names: ['cameraposition', 'camerapos', 'campos', 'eyeposition', 'eyepos', 'viewposition', 'viewpos', 'cameraworldposition'] },
  { id: 'mvp', label: 'World × view × projection', fits: matrix, names: ['mvp', 'modelviewprojection', 'modelviewproj', 'worldviewprojection', 'worldviewproj', 'wvp', 'matrixtransform', 'transform'] },
  { id: 'viewProjection', label: 'View × projection', fits: matrix, names: ['viewprojection', 'viewproj', 'vp', 'viewprojectionmatrix', 'viewprojmatrix', 'cameramatrix', 'camera'] },
  { id: 'model', label: 'World (model)', fits: matrix, names: ['world', 'model', 'worldmatrix', 'modelmatrix', 'objecttoworld'] },
  { id: 'view', label: 'View', fits: matrix, names: ['view', 'viewmatrix', 'worldtoview'] },
  { id: 'projection', label: 'Projection', fits: matrix, names: ['projection', 'proj', 'projectionmatrix', 'projmatrix'] },
  { id: 'modelView', label: 'World × view', fits: matrix, names: ['modelview', 'worldview', 'modelviewmatrix'] },
  { id: 'normal', label: 'Normal matrix', fits: matrix, names: ['normalmatrix', 'worldinversetranspose', 'inversetransposeworld', 'normalworld'] },
  { id: 'inverseModel', label: 'Inverse world', fits: matrix, names: ['inverseworld', 'worldinverse', 'inversemodel', 'worldtoobject', 'invworld'] },
  { id: 'inverseView', label: 'Inverse view', fits: matrix, names: ['inverseview', 'viewinverse', 'invview', 'viewtoworld'] },
  { id: 'inverseProjection', label: 'Inverse projection', fits: matrix, names: ['inverseprojection', 'projectioninverse', 'invprojection', 'invproj'] },
  { id: 'inverseViewProjection', label: 'Inverse view × projection', fits: matrix, names: ['inverseviewprojection', 'viewprojectioninverse', 'invviewprojection', 'invviewproj', 'inverseviewproj'] },
  { id: 'previousViewProjection', label: 'View × projection, previous frame', fits: matrix, names: ['previousviewprojection', 'previousviewproj', 'prevviewprojection', 'prevviewproj', 'lastviewprojection', 'viewprojectionprevious'] },
  { id: 'jitter', label: 'Camera jitter (clip space)', fits: vector(2), names: ['jitter', 'camerajitter', 'jitteroffset', 'subpixeljitter'] },
  // Only when the person chooses them: nothing says that a uniform called Volume is about a song.
  { id: 'volume', label: 'Music, volume', fits: real, names: [] }, { id: 'bass', label: 'Music, bass', fits: real, names: [] },
  { id: 'middle', label: 'Music, middle', fits: real, names: [] }, { id: 'treble', label: 'Music, treble', fits: real, names: [] },
  // A matrix passed as four vectors, one per row: ClipX..ClipW, MvpRow0..MvpRow3, World0..World3.
  ...([0, 1, 2, 3] as Row[]).flatMap((i): Auto[] => [
    { id: `clip${i}`, label: `World × view × projection, row ${i + 1}`, fits: vector(4), names: rows(['clip', 'mvp', 'wvp', 'worldviewproj', 'worldviewprojection', 'modelviewprojection', 'viewproj', 'viewprojection'], i) },
    { id: `world${i}`, label: `World, row ${i + 1}`, fits: vector(4), names: rows(['world', 'model', 'worldmatrix', 'modelmatrix'], i) },
  ]),
];

/** A point of the Halton sequence, from -0.5 to 0.5: the points of a few frames cover the pixel evenly. */
export function halton(index: number, base: number) { let f = 1, r = 0; for (let i = index + 1; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base); } return r - 0.5; }

/** iTime, u_Time, _Time and Time are the same name. */
const plain = (name: string) => name.replace(/^(?:u_|g_|m_|_|[iu](?=[A-Z]))/, '').replace(/_/g, '').toLowerCase();

export const autosFor = (leaf: Leaf) => AUTO.filter((a) => a.fits(leaf.type));
export const autoOf = (leaf: Leaf): AutoId | null => autosFor(leaf).find((a) => a.names.includes(plain(leaf.name)))?.id ?? null;

/** Where a value comes from until the person chooses: a range or a default in the code means it is set by hand, whatever its name. */
export const naturalSource = (leaf: Leaf, hint?: Hint): AutoId | 'manual' =>
  hint && (hint.default || hint.min !== undefined || hint.max !== undefined) ? 'manual' : autoOf(leaf) ?? 'manual';
export const sourceOf = (leaf: Leaf, hint: Hint | undefined, s: { sources: Record<string, AutoId | 'manual'>; values: Record<string, number[]> }): AutoId | 'manual' =>
  s.sources[leaf.path] ?? (s.values[leaf.path] ? 'manual' : naturalSource(leaf, hint));

export const fromMusic = (id: string) => id === 'bass' || id === 'middle' || id === 'treble' || id === 'volume';

/** What a uniform set by hand holds at one moment: its keys, if it has them, or the value chosen. */
export const valueOf = (leaf: Leaf, hint: Hint | undefined, s: { values: Record<string, number[]>; timeline?: Timeline }, time: number): number[] =>
  (s.timeline && trackAt(s.timeline, leaf.path, time)) ?? s.values[leaf.path] ?? defaultValue(leaf, hint);

/** The ends of a slider. Without a range in the code it grows with the value. */
export function rangeOf(leaf: Leaf, hint: Hint | undefined, value: number[]): { min: number; max: number; step: number } {
  const t = leaf.type, integer = t.kind !== 'mat' && t.comp !== 'f32', unsigned = t.kind !== 'mat' && t.comp === 'u32', most = Math.max(...value.map(Math.abs));
  const reach = most <= 1 ? 1 : most <= 10 ? 10 : 10 ** Math.ceil(Math.log10(most));
  const min = hint?.min ?? (unsigned ? 0 : integer ? -reach : value.some((v) => v < 0) || t.kind === 'vec' ? -reach : 0);
  const max = hint?.max ?? reach * (integer && reach === 1 ? 10 : 1);
  return { min, max, step: hint?.step ?? (integer ? 1 : Math.max(0.001, +((max - min) / 400).toPrecision(1))) };
}

/** Another value within the limits of a uniform, or null when moving it would only break the image. */
export function surprise(leaf: Leaf, hint: Hint | undefined, value: number[]): number[] | null {
  const t = leaf.type;
  if (t.kind === 'mat') return null;
  if (t.kind === 'vec' && t.n >= 3 && DIRECTION.test(leaf.name)) { const v = [0, 1, 2].map(() => Math.random() * 2 - 1); v[1] = Math.abs(v[1]) + 0.2; return value.map((x, i) => v[i] ?? x); }
  if (isColor(leaf, hint)) {
    const h = Math.random() * 6, s = 0.35 + Math.random() * 0.65, l = 0.3 + Math.random() * 0.7;
    const rgb = [0, 4, 2].map((o) => { const k = Math.max(0, Math.min(1, Math.abs(((h + o) % 6) - 3) - 1)); return +(l * (1 - s + s * k)).toFixed(3); });
    return value.map((x, i) => rgb[i] ?? x);
  }
  const r = rangeOf(leaf, hint, value), low = /opacity|alpha/i.test(leaf.name) ? r.min + (r.max - r.min) / 2 : r.min;
  return value.map(() => { const v = low + Math.random() * (r.max - low); return t.comp === 'f32' ? +v.toPrecision(4) : Math.round(v); });
}

/** `bottomUp`: the OpenGL convention, where y grows upwards. */
export function autoValue(id: AutoId, f: FrameInfo, bottomUp: boolean): number[] | Mat4 {
  const y = (v: number) => (bottomUp ? f.height - v : v);
  const viewProjection = () => multiply(f.projection, f.view);
  if (id.startsWith('clip')) return row(multiply(viewProjection(), f.model), +id[4]);
  if (id.startsWith('world')) return row(f.model, +id[5]);
  switch (id as Exclude<AutoId, `clip${Row}` | `world${Row}`>) {
    case 'phase': return [(f.time / 3) % 1];
    case 'time': return [f.time];
    case 'bass': return [f.sound[0]]; case 'middle': return [f.sound[1]]; case 'treble': return [f.sound[2]]; case 'volume': return [f.sound[3]];
    case 'delta': return [f.delta];
    case 'frame': return [f.frame];
    case 'aspect': return [f.width / f.height];
    case 'resolution': return [f.width, f.height, 1 / f.width, 1 / f.height];
    case 'texel': return [1 / f.width, 1 / f.height, f.width, f.height];
    case 'mouse': return [f.mouse[0], y(f.mouse[1]), f.mouse[2], y(f.mouse[3])];
    case 'mouse01': return [f.mouse[0] / f.width, y(f.mouse[1]) / f.height, f.mouse[2] / f.width, y(f.mouse[3]) / f.height];
    case 'eye': return [...f.eye, 1];
    case 'model': return f.model;
    case 'view': return f.view;
    case 'projection': return f.projection;
    case 'viewProjection': return viewProjection();
    case 'modelView': return multiply(f.view, f.model);
    case 'mvp': return multiply(viewProjection(), f.model);
    case 'normal': return transpose(invert(f.model));
    case 'inverseModel': return invert(f.model);
    case 'inverseView': return invert(f.view);
    case 'inverseProjection': return invert(f.projection);
    case 'inverseViewProjection': return invert(viewProjection());
    case 'previousViewProjection': return f.before;
    case 'jitter': return [f.jitter[0], f.jitter[1], 0, 0];
  }
}

/** Color0..Color4 are the steps of a ramp, from dark to light; all white would hide the effect. */
const RAMP = [[0.02, 0.03, 0.12, 1], [0.05, 0.18, 0.5, 1], [0.1, 0.5, 0.9, 1], [0.45, 0.85, 1, 1], [0.95, 1, 1, 1]];

/** The direction of the sun is one for the whole scene. */
export const isDirection = (leaf: Leaf) => leaf.type.kind === 'vec' && leaf.type.n >= 3 && DIRECTION.test(leaf.name);

const COLOR = /colou?r|tint|albedo|diffuse/i, DIRECTION = /direction|lightdir|sundir/i;
const ONE = /scale|intensity|speed|strength|amount|size|zoom|mix|opacity|alpha|brightness|power|exposure|radius|contrast|saturation/i;

export const isColor = (leaf: Leaf, hint?: Hint) =>
  leaf.type.kind === 'vec' && leaf.type.n >= 3 && leaf.type.comp === 'f32' && (!!hint?.color || COLOR.test(leaf.name));

export const count = (t: Leaf['type']) => (t.kind === 'mat' ? t.cols * t.rows : t.kind === 'vec' ? t.n : 1);

/** What a value holds before anyone touches it. */
export function defaultValue(leaf: Leaf, hint?: Hint): number[] {
  const t = leaf.type, n = count(t);
  if (hint?.default) return Array.from({ length: n }, (_, i) => hint.default![Math.min(i, hint.default!.length - 1)]);
  if (t.kind === 'mat') return Array.from({ length: n }, (_, i) => (Math.floor(i / t.rows) === i % t.rows ? 1 : 0));
  if (t.kind === 'vec' && t.n >= 3 && DIRECTION.test(leaf.name)) return [0.5, 0.8, 0.6, 0].slice(0, n);
  const step = isColor(leaf, hint) && leaf.name.match(/(\d)\]?$/);
  if (step) return RAMP[Math.min(+step[1], 4)].slice(0, n);
  if (isColor(leaf, hint)) return Array(n).fill(1);
  if (hint?.min !== undefined && hint.max !== undefined) {
    const middle = (hint.min + hint.max) / 2;
    return Array(n).fill(t.comp !== 'f32' ? Math.round(middle) : hint.min <= 1 && hint.max >= 1 ? 1 : middle);
  }
  return Array(n).fill(t.comp === 'f32' && ONE.test(leaf.name) ? 1 : leaf.control ? 0.5 : 0);
}

export function write(view: DataView, leaf: Leaf, v: ArrayLike<number>) {
  const t = leaf.type;
  if (t.kind === 'mat') {
    const stride = t.rows === 2 ? 8 : 16;
    for (let c = 0; c < t.cols; c++) for (let r = 0; r < t.rows; r++) view.setFloat32(leaf.offset + c * stride + r * 4, v[c * t.rows + r] ?? 0, true);
    return;
  }
  for (let i = 0; i < count(t); i++) {
    const at = leaf.offset + i * 4, x = v[i] ?? 0;
    if (t.comp === 'f32') view.setFloat32(at, x, true); else if (t.comp === 'i32') view.setInt32(at, x, true); else view.setUint32(at, Math.max(0, x), true);
  }
}

/**
 * Whether the shader multiplies row vectors, mul(v, M), as XNA and MonoGame do. It looks at the side where the
 * matrices of the camera appear in the products.
 */
export function usesRowVectors(code: string, matrices: string[]): boolean {
  let left = 0, right = 0;
  for (const name of matrices)
    for (const m of code.matchAll(new RegExp(`let (\\w+) = [\\w.]*\\b${name}_?;`, 'g'))) {
      if (new RegExp(`\\(${m[1]} \\*`).test(code)) left++;
      if (new RegExp(`\\* ${m[1]}\\)`).test(code)) right++;
    }
  return right > 0 && left === 0;
}
