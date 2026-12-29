// Values that change by themselves: keys on a line of time that starts again when it ends.
export type Key = { t: number; v: number[] };
export type Ease = 'smooth' | 'linear' | 'step';
export type Timeline = { length: number; ease: Ease; tracks: Record<string, Key[]> };

export const emptyTimeline = (): Timeline => ({ length: 4, ease: 'smooth', tracks: {} });
export const moment = (time: number, length: number) => ((time % length) + length) % length;

/** The value at one moment. From the last key it goes back to the first one, so the end meets the start. */
export function trackAt(line: Timeline, path: string, time: number): number[] | null {
  const keys = line.tracks[path];
  if (!keys?.length) return null;
  const t = moment(time, line.length);
  let after = keys.findIndex((k) => k.t > t);
  if (after < 0) after = keys.length;
  const a = keys[(after - 1 + keys.length) % keys.length], b = keys[after % keys.length];
  const from = after === 0 ? a.t - line.length : a.t, to = after === keys.length ? b.t + line.length : b.t;
  if (a === b || line.ease === 'step' || to <= from) return a.v;
  let u = (t - from) / (to - from);
  if (line.ease === 'smooth') u = u * u * (3 - 2 * u);
  return a.v.map((x, i) => x + ((b.v[i] ?? x) - x) * u);
}

/** Two keys closer than this are the same one. */
export const NEAR = 0.04;
export const keyAt = (line: Timeline | undefined, path: string, time: number) =>
  line?.tracks[path]?.find((k) => Math.abs(k.t - moment(time, line.length)) < NEAR) ?? null;

export function putKey(line: Timeline, path: string, time: number, v: number[]) {
  if (!line.tracks[path]) line.tracks[path] = [];
  const t = +moment(time, line.length).toFixed(3), keys = line.tracks[path], have = keys.find((k) => Math.abs(k.t - t) < NEAR);
  if (have) have.v = [...v]; else { keys.push({ t, v: [...v] }); keys.sort((a, b) => a.t - b.t); }
}
export function dropKey(line: Timeline, path: string, key: Key) {
  const keys = line.tracks[path], i = keys?.findIndex((k) => k.t === key.t) ?? -1;
  if (i >= 0) keys.splice(i, 1);
  if (!keys?.length) delete line.tracks[path];
}
