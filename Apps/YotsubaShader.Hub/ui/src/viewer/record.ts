// Images, GIFs and videos of the scene. Each one is drawn frame by frame, so it does not depend on how fast the computer is.
import { Gif } from './gif';
import { SILENCE } from './live';
import { Mp4 } from './mp4';
import { Preview, type Gpu } from './render';
import type { Plan } from './resolve';
import { fromMusic, sourceOf } from './values';
import type { viewer as Viewer } from './viewer.svelte';

export type Scene = Awaited<ReturnType<(typeof Viewer)['scene']>>;
export type Film = { width: number; height: number; fps: number; seconds: number; speed: number; /** The model gives one whole turn. */ turn: boolean; /** The end meets the start. */ loop: boolean; signal: AbortSignal; progress: (done: number) => void };

const used = (p: Plan) => [...p.leaves].flatMap(([g, list]) => (p.item.module.entries.some((e) => e.uses.has(g)) ? list : []));
/** Something of a frame depends on the ones before: a simulation or a pass that reads its own image. */
const remembers = (plans: Plan[]) => plans.some((p, i) => p.buffers.some((b) => b.global.writable) || [...p.textures.values()].some((t) => t.kind === 'pass' && plans.findIndex((x) => x.item.key === t.key) >= i));

/** How often the scene repeats, in seconds of the clock. `exact` is false when something in it never repeats. */
export function cycle(plans: Plan[], clip: (p: Plan) => number): { exact: boolean; periods: number[] } {
  const periods: number[] = [];
  let exact = !remembers(plans);
  for (const p of plans) {
    for (const l of used(p)) {
      const s = sourceOf(l, p.item.hints[l.name], p.item.settings);
      if (s === 'time' || s === 'frame' || fromMusic(s)) exact = false;
      else if (s === 'phase') periods.push(3);
      else if (s === 'manual' && p.item.settings.timeline?.tracks[l.path]) periods.push(p.item.settings.timeline.length);
    }
    if ([...p.textures.values()].some((t) => t.kind === 'music' || t.kind === 'camera')) exact = false;
    if (p.item.mesh?.rig) { const d = clip(p); if (d > 0) periods.push(d); }
  }
  return { exact, periods: [...new Set(periods.map((x) => +x.toFixed(4)))] };
}
const fits = (seconds: number, period: number) => { const n = seconds / period; return n > 0.5 && Math.abs(n - Math.round(n)) * period < 0.012; };
export const repeats = (c: ReturnType<typeof cycle>, seconds: number) => c.exact && c.periods.every((p) => fits(seconds, p));
/** The shortest time after which everything starts again, or a length that looks good. */
export function suggested(c: ReturnType<typeof cycle>): number {
  const long = Math.max(0, ...c.periods);
  if (!long) return 4;
  for (let n = 1; n * long <= 30; n++) if (c.periods.every((p) => fits(n * long, p))) return +(n * long).toFixed(3);
  return +long.toFixed(3);
}

/** Draws on textures and brings their pixels back. */
class Reader {
  private out: GPUTexture; private buffer: GPUBuffer; private row: number;
  constructor(private gpu: Gpu, readonly width: number, readonly height: number) {
    this.row = Math.ceil((width * 4) / 256) * 256;
    this.out = gpu.device.createTexture({ size: [width, height], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.buffer = gpu.device.createBuffer({ size: this.row * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  }
  async read(paint: (encoder: GPUCommandEncoder, to: GPUTextureView) => void): Promise<Uint8Array<ArrayBuffer>> {
    const { device } = this.gpu, encoder = device.createCommandEncoder();
    paint(encoder, this.out.createView());
    encoder.copyTextureToBuffer({ texture: this.out }, { buffer: this.buffer, bytesPerRow: this.row }, [this.width, this.height]);
    device.queue.submit([encoder.finish()]);
    await this.buffer.mapAsync(GPUMapMode.READ);
    const data = new Uint8Array(this.buffer.getMappedRange()), pixels = new Uint8Array(this.width * this.height * 4);
    for (let y = 0; y < this.height; y++) pixels.set(data.subarray(y * this.row, y * this.row + this.width * 4), y * this.width * 4);
    this.buffer.unmap();
    return pixels;
  }
  destroy() { this.out.destroy(); this.buffer.destroy(); }
}
const blank = (encoder: GPUCommandEncoder, to: GPUTextureView, clear: number[]) => encoder.beginRenderPass({ colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store', clearValue: clear }] }).end();

async function preview(scene: Scene): Promise<Preview> {
  const p = new Preview(scene.gpu), problems = await p.set(scene.plans);
  if (problems.length) { p.dispose(); throw new Error(problems[0].message); }
  return p;
}
const heard = new Uint8Array(4096);
function hear(scene: Scene, seconds: number) { if (!scene.song) return SILENCE; const s = scene.song.analyse(scene.songTime + seconds, heard); scene.gpu.hear(heard); return s; }

/** The image of this moment. A transparent one is drawn over black and over white: what changes between them is what can be seen through. */
export async function picture(scene: Scene, width: number, height: number, transparent: boolean): Promise<Blob> {
  const clears = transparent ? [[0, 0, 0, 1], [1, 1, 1, 1]] : [[...scene.background, 1]], sides = await Promise.all(clears.map(() => preview(scene))), reader = new Reader(scene.gpu, width, height);
  try {
    const sky = scene.sky && !transparent, sound = hear(scene, 0), steps = remembers(scene.plans) ? Math.min(600, Math.max(1, Math.round(scene.time * 60))) : 1;
    let images = sides.map((): ReturnType<Preview['draw']> => null);
    for (let i = 0; i < steps; i++) {
      const time = scene.time - (steps - 1 - i) / 60, frame = scene.frame(Math.max(0, time), 1 / 60, steps > 1 ? i : Math.round(scene.time * 60), scene.angle, width, null, sound);
      images = sides.map((p, k) => p.draw(frame, width, height, { clear: clears[k], sky }));
      if (i % 30 === 29) await scene.gpu.device.queue.onSubmittedWorkDone();
    }
    const [a, b] = images, pixels = await reader.read((encoder, to) => {
      if (!a) blank(encoder, to, transparent ? [0, 0, 0, 0] : clears[0]);
      else if (b) scene.gpu.pair(encoder, a.view, b.view, to, 'rgba8unorm', 'matte');
      else scene.gpu.copy(encoder, a.view, to, 'rgba8unorm', 'show');
    });
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height), 0, 0);
    return await canvas.convertToBlob({ type: 'image/png' });
  } finally { reader.destroy(); for (const p of sides) p.dispose(); }
}

async function play(scene: Scene, exact: boolean, f: Film, each: (pixels: Uint8Array<ArrayBuffer>, index: number) => Promise<void> | void) {
  const count = Math.max(1, Math.round(f.seconds * f.fps)), state = remembers(scene.plans), steps = state ? Math.max(1, Math.round(60 / f.fps)) : 1;
  // Unless it repeats by itself, what comes after the end is mixed with the start.
  const fade = f.loop && !exact ? Math.min(1, f.seconds * 0.25) : 0, start = state || (f.loop && exact) ? 0 : scene.time;
  const reader = new Reader(scene.gpu, f.width, f.height), main = await preview(scene), after = fade ? await preview(scene) : null;
  const clear = [...scene.background, 1], still = scene.angle;
  try {
    /** `seconds` since the first frame that is drawn; `turn` is how far the video is. */
    const draw = (p: Preview, seconds: number, turn: number, sound = SILENCE) => {
      let image: ReturnType<Preview['draw']> = null;
      for (let k = steps - 1; k >= 0; k--) {
        const t = seconds - k / f.fps / steps;
        image = p.draw(scene.frame(Math.max(0, start + t * f.speed), f.speed / f.fps / steps, Math.max(0, Math.round((start + t) * f.fps * steps)), f.turn ? still + turn * Math.PI * 2 : still, f.width, Math.max(0, start + t * f.speed), sound), f.width, f.height, { clear, sky: scene.sky });
      }
      return image;
    };
    // A simulation goes on from where it would be, as far as ten seconds.
    const warm = state ? Math.round(Math.min(10, scene.time) * f.fps) : 0, first = Math.round(fade * f.fps);
    for (let i = 0; i < warm + (state ? first : 0); i++) { f.signal.throwIfAborted(); draw(main, i / f.fps, 0); if (i % 20 === 19) await scene.gpu.device.queue.onSubmittedWorkDone(); }
    if (after && state) for (let i = 0; i < warm; i++) { draw(after, i / f.fps, 0); if (i % 20 === 19) await scene.gpu.device.queue.onSubmittedWorkDone(); }
    for (let i = 0; i < count; i++) {
      f.signal.throwIfAborted();
      const at = i + first, turn = i / count, sound = hear(scene, i / f.fps), a = draw(main, (warm + at) / f.fps, turn, sound), k = at - count;
      const b = after && k >= 0 ? draw(after, (warm + k) / f.fps, turn, sound) : null;
      await each(await reader.read((encoder, to) => {
        if (!a) blank(encoder, to, clear);
        else if (b) scene.gpu.pair(encoder, a.view, b.view, to, 'rgba8unorm', 'blend', (k + 0.5) / first);
        else scene.gpu.copy(encoder, a.view, to, 'rgba8unorm', 'show');
      }), i);
      f.progress((i + 1) / count);
    }
  } finally { reader.destroy(); main.dispose(); after?.dispose(); }
}

export async function gif(scene: Scene, exact: boolean, f: Film): Promise<Blob> {
  const g = new Gif(f.width, f.height, Math.round(100 / f.fps));
  await play(scene, exact, f, (pixels) => g.add(pixels));
  return g.end();
}

export async function video(scene: Scene, exact: boolean, f: Film): Promise<Blob> {
  if (typeof VideoEncoder === 'undefined') throw new Error('This window cannot make videos. A GIF does work.');
  const base = { width: f.width, height: f.height, framerate: f.fps, bitrate: Math.round(Math.min(90e6, Math.max(4e6, f.width * f.height * f.fps * 0.16))), avc: { format: 'avc' as const } };
  let config: VideoEncoderConfig | null = null;
  for (const codec of ['avc1.640033', 'avc1.640034', 'avc1.4d0033', 'avc1.42003e', 'avc1.42e01f']) {
    const c = { ...base, codec };
    if ((await VideoEncoder.isConfigSupported(c).catch(() => null))?.supported) { config = c; break; }
  }
  if (!config) throw new Error('This computer cannot make an H.264 video of this size. Try a smaller one.');
  const { song } = scene, sound = song ? { rate: song.buffer.sampleRate, channels: 2 } : null, audioConfig = sound && { codec: 'mp4a.40.2', sampleRate: sound.rate, numberOfChannels: 2, bitrate: 192000 };
  const hearing = !!audioConfig && typeof AudioEncoder !== 'undefined' && !!(await AudioEncoder.isConfigSupported(audioConfig).catch(() => null))?.supported;
  const file = new Mp4(f.width, f.height, hearing ? sound : null);
  if (sound && !hearing) throw new Error('This window cannot add the sound of the song to a video.');
  let failed: Error | null = null;
  const encoder = new VideoEncoder({ output: (chunk, about) => file.addVideo(chunk, about), error: (e) => { failed = e; } });
  encoder.configure(config);
  try {
    await play(scene, exact, f, async (pixels, i) => {
      if (failed) throw failed;
      const frame = new VideoFrame(pixels, { format: 'RGBX', codedWidth: f.width, codedHeight: f.height, timestamp: Math.round((i * 1e6) / f.fps), duration: Math.round(1e6 / f.fps), colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true } });
      encoder.encode(frame, { keyFrame: i % (f.fps * 2) === 0 });
      frame.close();
      while (encoder.encodeQueueSize > 6 && !failed) await new Promise((r) => setTimeout(r, 4));
    });
    await encoder.flush();
    if (failed) throw failed;
    if (hearing) await listen(scene, f.seconds, audioConfig!, file);
  } finally { if (encoder.state !== 'closed') encoder.close(); }
  return file.end(f.fps);
}

/** The part of the song that goes with the video. */
async function listen({ song, songTime }: Scene, seconds: number, config: AudioEncoderConfig, file: Mp4) {
  const { buffer } = song!, rate = buffer.sampleRate, total = Math.floor(seconds * rate), from = Math.floor(songTime * rate);
  let failed: Error | null = null;
  const encoder = new AudioEncoder({ output: (chunk, about) => file.addAudio(chunk, about), error: (e) => { failed = e; } });
  encoder.configure(config);
  const sides = [buffer.getChannelData(0), buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1))], SIZE = 4096;
  for (let at = 0; at < total; at += SIZE) {
    const n = Math.min(SIZE, total - at), data = new Float32Array(n * 2);
    for (let c = 0; c < 2; c++) for (let i = 0; i < n; i++) data[c * n + i] = sides[c][(from + at + i) % buffer.length] * Math.min(1, (total - at - i) / (rate * 0.05));
    const part = new AudioData({ format: 'f32-planar', sampleRate: rate, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((at * 1e6) / rate), data });
    encoder.encode(part); part.close();
  }
  await encoder.flush(); encoder.close();
  if (failed) throw failed;
}
