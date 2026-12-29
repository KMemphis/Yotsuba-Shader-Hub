// Writes MP4 files with one H.264 video and, if there is a song, its AAC audio.
type Sample = { data: Uint8Array; key: boolean; time: number; duration: number };
type Bytes = Uint8Array<ArrayBuffer>;

const join = (...parts: (Uint8Array | number[])[]): Bytes => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const u32 = (...v: number[]) => v.flatMap((x) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255]);
const u16 = (...v: number[]) => v.flatMap((x) => [(x >> 8) & 255, x & 255]);
const name = (s: string) => [...s].map((c) => c.charCodeAt(0));
const box = (type: string, ...parts: (Uint8Array | number[])[]) => { const body = join(...parts); return join(u32(body.length + 8), name(type), body); };
const full = (type: string, version: number, flags: number, ...parts: (Uint8Array | number[])[]) => box(type, [version, 0, 0, flags], ...parts);
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
/** Equal numbers in a row are written once. */
const runs = (v: number[]) => { const out: [number, number][] = []; for (const x of v) if (out.at(-1)?.[1] === x) out.at(-1)![0]++; else out.push([1, x]); return out; };

const PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
const TRANSFER: Record<string, number> = { bt709: 1, smpte170m: 6, linear: 8, 'iec61966-2-1': 13 };
const SPACE: Record<string, number> = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 };

export class Mp4 {
  private video: Sample[] = []; private audio: Sample[] = [];
  private avc: Bytes | null = null; private colour: VideoColorSpaceInit | null = null; private aac: Bytes | null = null;
  constructor(private width: number, private height: number, private sound: { rate: number; channels: number } | null) {}

  addVideo(chunk: EncodedVideoChunk, about?: EncodedVideoChunkMetadata) {
    const c = about?.decoderConfig;
    if (c?.description) { this.avc = bytesOf(c.description); this.colour = c.colorSpace ?? null; }
    this.video.push(sample(chunk));
  }
  addAudio(chunk: EncodedAudioChunk, about?: EncodedAudioChunkMetadata) {
    if (about?.decoderConfig?.description) this.aac = bytesOf(about.decoderConfig.description);
    this.audio.push(sample(chunk));
  }

  end(fps: number): Blob {
    if (!this.avc || !this.video.length) throw new Error('The video encoder gave nothing.');
    const S = 90000, step = Math.round(S / fps), tracks = [{ samples: this.video, scale: S, video: true, start: 0 }];
    if (this.sound && this.audio.length) tracks.push({ samples: this.audio, scale: this.sound.rate, video: false, start: 0 });
    // Half a second of video and half of audio, one after the other, so a player never has to jump.
    const data: Uint8Array[] = [], chunks: { at: number; count: number }[][] = tracks.map(() => []), next = tracks.map(() => 0);
    let at = 0;
    for (let until = 0.5; next.some((n, i) => n < tracks[i].samples.length); until += 0.5) tracks.forEach((t, i) => {
      const from = next[i], start = at, place = (k: number) => (t.video ? k / fps : t.samples[k].time / 1e6);
      while (next[i] < t.samples.length && place(next[i]) < until) { const d = t.samples[next[i]++].data; data.push(d); at += d.length; }
      if (next[i] > from) chunks[i].push({ at: start, count: next[i] - from });
    });
    const file = box('ftyp', name('isom'), u32(0x200), name('isomiso2avc1mp41'));
    const seconds = this.video.length / fps, long = at + 65536 * 4 > 0xffffffff;
    const make = (base: number) => box('moov',
      full('mvhd', 0, 0, u32(0, 0, 1000, Math.round(seconds * 1000), 0x10000), [1, 0], new Uint8Array(10), MATRIX, new Uint8Array(24), u32(tracks.length + 1)),
      ...tracks.map((t, i) => this.track(t, i + 1, chunks[i].map((c) => ({ ...c, at: c.at + base })), seconds, step, long)));
    const head = long ? 16 : 8, size = file.length + make(0).length + head, total = at + head;
    return new Blob([file, make(size), join(u32(long ? 1 : total), name('mdat'), long ? u32(Math.floor(total / 2 ** 32), total % 2 ** 32) : []), ...(data as Bytes[])], { type: 'video/mp4' });
  }

  private track(t: { samples: Sample[]; scale: number; video: boolean }, id: number, chunks: { at: number; count: number }[], seconds: number, step: number, long: boolean): Bytes {
    const { samples, scale, video } = t, n = samples.length, duration = video ? n * step : n * 1024;
    // With frames that depend on later ones, the order of the file is not the order on screen.
    const shown = video ? samples.map((s) => Math.round((s.time / 1e6) * scale)) : [], first = Math.min(...shown), late = shown.map((p, i) => p - first - i * step), shift = video ? Math.max(0, -Math.min(...late)) : 0, moved = late.some((v) => Math.abs(v) > 1);
    const counts = runs(chunks.map((c) => c.count));
    let chunk = 1;
    const stsc = counts.flatMap(([k, per]) => { const at = chunk; chunk += k; return u32(at, per, 1); });
    const keys = samples.flatMap((s, i) => (s.key ? [i + 1] : []));
    const entry = video
      ? box('avc1', new Uint8Array(6), u16(1), new Uint8Array(16), u16(this.width, this.height), u32(0x480000, 0x480000, 0), u16(1), new Uint8Array(32), u16(24, 0xffff), box('avcC', this.avc!), ...this.colr())
      : box('mp4a', new Uint8Array(6), u16(1), new Uint8Array(8), u16(this.sound!.channels, 16, 0, 0), u32(this.sound!.rate * 65536), this.esds());
    return box('trak',
      full('tkhd', 0, 3, u32(0, 0, id, 0, Math.round(seconds * 1000), 0, 0), u16(0, 0, video ? 0 : 0x100, 0), MATRIX, u32(video ? this.width * 65536 : 0, video ? this.height * 65536 : 0)),
      box('edts', full('elst', 0, 0, u32(1, Math.round(seconds * 1000), shift, 0x10000))),
      box('mdia', full('mdhd', 0, 0, u32(0, 0, scale, duration), u16(0x55c4, 0)),
        full('hdlr', 0, 0, u32(0), name(video ? 'vide' : 'soun'), new Uint8Array(12), name(video ? 'Video' : 'Sound'), [0]),
        box('minf', video ? full('vmhd', 0, 1, new Uint8Array(8)) : full('smhd', 0, 0, new Uint8Array(4)),
          box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))),
          box('stbl', full('stsd', 0, 0, u32(1), entry),
            full('stts', 0, 0, u32(1, n, video ? step : 1024)),
            ...(video && moved ? [(() => { const r = runs(late.map((v) => v + shift)); return full('ctts', 0, 0, u32(r.length), r.flatMap(([k, v]) => u32(k, v))); })()] : []),
            ...(video ? [full('stss', 0, 0, u32(keys.length, ...keys))] : []),
            full('stsc', 0, 0, u32(counts.length), stsc),
            full('stsz', 0, 0, u32(0, n), samples.flatMap((s) => u32(s.data.length))),
            long ? full('co64', 0, 0, u32(chunks.length), chunks.flatMap((c) => u32(Math.floor(c.at / 2 ** 32), c.at % 2 ** 32))) : full('stco', 0, 0, u32(chunks.length), chunks.flatMap((c) => u32(c.at)))))));
  }
  private colr(): Bytes[] {
    const c = this.colour;
    if (!c?.primaries || !c.transfer || !c.matrix) return [];
    return [box('colr', name('nclx'), u16(PRIMARIES[c.primaries] ?? 2, TRANSFER[c.transfer] ?? 2, SPACE[c.matrix] ?? 2), [c.fullRange ? 128 : 0])];
  }
  private esds(): Bytes {
    const { rate, channels } = this.sound!, index = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000].indexOf(rate);
    const own = this.aac ?? new Uint8Array([(2 << 3) | (index >> 1), ((index & 1) << 7) | (channels << 3)]);
    // Some encoders already give the whole descriptor.
    if (own[0] === 3) return full('esds', 0, 0, own);
    const tag = (id: number, ...body: (Uint8Array | number[])[]) => { const b = join(...body); return join([id, b.length], b); };
    return full('esds', 0, 0, tag(3, u16(0), [0], tag(4, [0x40, 0x15, 0, 0, 0], u32(192000, 192000), tag(5, own)), tag(6, [2])));
  }
}
const bytesOf = (d: AllowSharedBufferSource): Bytes => (ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d as ArrayBuffer)).slice() as Bytes;
const sample = (c: EncodedVideoChunk | EncodedAudioChunk): Sample => { const data = new Uint8Array(c.byteLength); c.copyTo(data); return { data, key: c.type === 'key', time: c.timestamp, duration: c.duration ?? 0 }; };
