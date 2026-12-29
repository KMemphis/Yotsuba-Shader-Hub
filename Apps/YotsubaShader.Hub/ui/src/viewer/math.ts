// 4x4 matrices in column order (what WGSL reads), clip space with z from 0 to 1, and the orbit camera of the preview.
export type Mat4 = Float32Array;
export type Vec3 = [number, number, number];

export const identity = (): Mat4 => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export function multiply(a: Mat4, b: Mat4): Mat4 {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

export function transpose(m: ArrayLike<number>): Mat4 {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = m[r * 4 + c];
  return o;
}

export function invert(m: Mat4): Mat4 {
  const a = Array.from({ length: 4 }, (_, r) => Array.from({ length: 8 }, (_, c) => (c < 4 ? m[c * 4 + r] : c - 4 === r ? 1 : 0)));
  for (let i = 0; i < 4; i++) {
    let p = i;
    for (let r = i + 1; r < 4; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
    [a[i], a[p]] = [a[p], a[i]];
    const d = a[i][i];
    if (!d) return identity();
    for (let c = 0; c < 8; c++) a[i][c] /= d;
    for (let r = 0; r < 4; r++) if (r !== i) { const k = a[r][i]; for (let c = 0; c < 8; c++) a[r][c] -= k * a[i][c]; }
  }
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r][c + 4];
  return o;
}

export function perspective(fov: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fov / 2), m = new Float32Array(16);
  m[0] = f / aspect; m[5] = f; m[10] = far / (near - far); m[11] = -1; m[14] = (near * far) / (near - far);
  return m;
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const normalize = (a: Vec3): Vec3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

export function lookAt(eye: Vec3, target: Vec3): Mat4 {
  const z = normalize(sub(eye, target)), x = normalize(cross([0, 1, 0], z)), y = cross(z, x);
  return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
}

export type CameraState = { yaw: number; pitch: number; distance: number; target: Vec3 };
export const startCamera = (): CameraState => ({ yaw: 0.6, pitch: 0.35, distance: 3.2, target: [0, 0, 0] });

export function eye(c: CameraState): Vec3 {
  const p = Math.cos(c.pitch) * c.distance;
  return [c.target[0] + p * Math.sin(c.yaw), c.target[1] + c.distance * Math.sin(c.pitch), c.target[2] + p * Math.cos(c.yaw)];
}

/** Moves the point the camera looks at, following the screen. */
export function pan(c: CameraState, dx: number, dy: number) {
  const z = normalize(sub(eye(c), c.target)), x = normalize(cross([0, 1, 0], z)), y = cross(z, x), k = c.distance * 0.0015;
  c.target = [0, 1, 2].map((i) => c.target[i] + (-x[i] * dx + y[i] * dy) * k) as Vec3;
}

export function rotationY(a: number): Mat4 {
  const m = identity();
  m[0] = m[10] = Math.cos(a); m[8] = Math.sin(a); m[2] = -Math.sin(a);
  return m;
}
