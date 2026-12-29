// What comes from outside the shader while it runs: a song and the webcam. Neither is saved nor sent anywhere.

const N = 2048;
/** Bass, middle, treble and volume, from 0 to 1. */
export type Sound = [number, number, number, number];
export const SILENCE: Sound = [0, 0, 0, 0];

/** One output for every song. A page may only start it in a click, so the click that asks for a song starts it, before the file dialog. */
let output: AudioContext | null = null;
export function unlock() {
  // The same rate for every device: some have rates that no video accepts.
  output ??= new AudioContext({ sampleRate: 48000 });
  void output.resume();
}

/** A song that is already decoded, so what it sounds like at any moment can be asked for, also while a video is made. */
export class Music {
  readonly mono: Float32Array;
  private node: AudioBufferSourceNode | null = null; private gain: GainNode;
  private from = 0; private started = 0;
  private window = new Float32Array(N); private re = new Float64Array(N); private im = new Float64Array(N);

  private constructor(private context: AudioContext, readonly buffer: AudioBuffer) {
    this.gain = context.createGain(); this.gain.connect(context.destination);
    this.mono = new Float32Array(buffer.length);
    for (let c = 0; c < buffer.numberOfChannels; c++) { const d = buffer.getChannelData(c); for (let i = 0; i < d.length; i++) this.mono[i] += d[i] / buffer.numberOfChannels; }
    for (let i = 0; i < N; i++) { const a = (2 * Math.PI * i) / N; this.window[i] = 0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a); }
  }
  static async load(bytes: ArrayBuffer): Promise<Music> {
    if (!output) unlock();
    const context = output!;
    try { return new Music(context, await context.decodeAudioData(bytes)); }
    catch { throw new Error('This song could not be read. Try an MP3, M4A or WAV file.'); }
  }

  get duration() { return this.buffer.duration; }
  get playing() { return !!this.node; }
  /** The browser waits for a click before it lets a page make noise. */
  get waiting() { return this.playing && this.context.state !== 'running'; }
  get position() { return this.node ? (this.from + this.context.currentTime - this.started) % this.duration : this.from; }
  set volume(v: number) { this.gain.gain.value = v; }

  play() {
    if (this.node) { void this.context.resume(); return; }
    const node = (this.node = this.context.createBufferSource());
    node.buffer = this.buffer; node.loop = true; node.connect(this.gain);
    void this.context.resume();
    this.started = this.context.currentTime; node.start(0, this.from);
  }
  pause() { if (!this.node) return; this.from = this.position; this.node.stop(); this.node.disconnect(); this.node = null; }
  seek(t: number) { const was = this.playing; this.pause(); this.from = Math.max(0, Math.min(this.duration - 0.01, t)); if (was) this.play(); }
  close() { this.pause(); this.gain.disconnect(); }

  /** One moment as Shadertoy gives it: 512 × 2 pixels, the frequencies in the first row and the wave in the second. */
  analyse(time: number, out: Uint8Array): Sound {
    const rate = this.buffer.sampleRate, end = Math.floor((time % this.duration) * rate), bins = new Float64Array(512);
    // Each moment keeps something of the ones before, so the bars fall instead of jumping.
    let weight = 1, total = 0;
    for (let k = 0; k < 8; k++, weight *= 0.8) {
      const at = end - Math.round((k * rate) / 60) - N;
      total += weight;
      if (at + N <= 0) continue;
      for (let i = 0; i < N; i++) { this.re[i] = (this.mono[at + i] ?? 0) * this.window[i]; this.im[i] = 0; }
      fft(this.re, this.im);
      for (let i = 0; i < 512; i++) bins[i] += (weight * Math.hypot(this.re[i], this.im[i])) / N;
    }
    const level = (i: number) => Math.max(0, Math.min(1, (20 * Math.log10(bins[i] / total + 1e-9) + 100) / 70));
    let power = 0;
    for (let i = 0; i < 512; i++) {
      const wave = this.mono[end - 512 + i] ?? 0, f = level(i) * 255;
      out.set([f, f, f, 255], i * 4);
      const w = Math.max(0, Math.min(255, wave * 127.5 + 127.5));
      out.set([w, w, w, 255], (512 + i) * 4);
    }
    for (let i = 0; i < N; i++) power += (this.mono[end - N + i] ?? 0) ** 2;
    const band = (a: number, b: number) => { const lo = Math.max(1, Math.round((a * N) / rate)), hi = Math.min(511, Math.round((b * N) / rate)); let s = 0; for (let i = lo; i <= hi; i++) s += level(i); return s / (hi - lo + 1); };
    return [band(20, 150), band(300, 2000), band(4000, 10000), Math.min(1, Math.sqrt(power / N) * 2.5)];
  }
}

function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a), half = len >> 1;
    for (let i = 0; i < n; i += len) for (let k = 0, cr = 1, ci = 0; k < half; k++) {
      const p = i + k, q = p + half, xr = re[q] * cr - im[q] * ci, xi = re[q] * ci + im[q] * cr;
      re[q] = re[p] - xr; im[q] = im[p] - xi; re[p] += xr; im[p] += xi;
      const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
    }
  }
}

export class Webcam {
  private constructor(readonly video: HTMLVideoElement, private stream: MediaStream) {}
  static async open(): Promise<Webcam> {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This window has no access to a camera.');
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }); }
    catch (e) {
      const name = (e as DOMException).name;
      throw new Error(name === 'NotFoundError' || name === 'OverconstrainedError' ? 'No camera was found.' : name === 'NotReadableError' ? 'Another program is using the camera.' : 'The camera is not allowed. Allow it for Yotsuba Shader Hub in the privacy settings of the system, and choose it again.');
    }
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true; video.srcObject = stream;
    await video.play();
    return new Webcam(video, stream);
  }
  get ready() { return this.video.readyState >= 2 && this.video.videoWidth > 0; }
  close() { for (const t of this.stream.getTracks()) t.stop(); this.video.srcObject = null; }
}
