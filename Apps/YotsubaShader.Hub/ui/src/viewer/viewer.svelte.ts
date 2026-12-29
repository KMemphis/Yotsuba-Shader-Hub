import * as api from './api';
import { eye, identity, lookAt, pan, perspective, rotationY, startCamera, type CameraState } from './math';
import { readModel, shape, type Mesh, type Shape } from './mesh';
import { Gpu, Preview, type PassProblem } from './render';
import { emptySettings, resolve, type AssetRef, type PassItem, type Plan, type Settings } from './resolve';
import { parseModule, type Module } from './wgsl';

/** One step of the image: a shader of the project. At first there is only the shader chosen in the list. */
export type Pass = { key: string; id: string; enabled: boolean };
type Compiled = { result: api.CompileResult; module: Module | null; error?: string };

type Saved = Partial<{ settings: Record<string, Settings>; chains: Record<string, Pass[]>; main: string; camera: CameraState; background: [number, number, number]; spin: boolean }>;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const newKey = () => Math.random().toString(36).slice(2, 8);

class Viewer {
  /** The project that is open, and the ones opened before. */
  project = $state.raw<api.ProjectInfo | null>(null);
  recent = $state.raw<api.RecentProject[]>([]);
  ready = $state(false);
  opening = $state(false);
  failure = $state('');
  restoring = $state(false);
  thumbs = $state<Record<string, number>>({});

  /** The shader chosen in the list. The passes added to it are remembered with it. */
  main = $state('');
  private chains: Record<string, Pass[]> = {};
  passes = $state<Pass[]>([]);
  selected = $state('');
  /** Kept by shader, so opening one again brings back its values. */
  settings = $state<Record<string, Settings>>({});
  compiled = $state.raw<Record<string, Compiled>>({});
  compiling = $state(0);
  problems = $state.raw<PassProblem[]>([]);
  gpuError = $state('');
  plans = $state.raw<Plan[]>([]);
  /** The pass to look at; null is the final image. */
  show = $state<string | null>(null);

  playing = $state(true);
  speed = $state(1);
  spin = $state(false);
  background = $state<[number, number, number]>([0.08, 0.08, 0.1]);
  time = $state(0);
  fps = $state(0);
  size = $state<[number, number]>([0, 0]);
  imageTick = $state(0);

  camera: CameraState = startCamera();
  mouse = [0, 0, 0, 0];
  private gpu: Gpu | null = null;
  private preview: Preview | null = null;
  private meshes = new Map<string, Mesh | 'loading' | { error: string }>();
  private clock = 0; private frame = 0; private last = 0; private angle = 0; private dirty = true;
  private turn = 0; private saveTimer = 0; private recompile = 0;

  private started = false; private epoch = 0;
  /** The first time it opens the last project again; after that everything is still here. */
  async start() {
    if (this.started) return;
    this.started = true;
    try {
      const { open, projects } = await api.getProjects();
      this.recent = projects;
      // Changes made before the connection was open would be lost, so the list is read once more when it is.
      api.listen((e) => void this.on(e), () => void this.refresh());
      const last = open ?? projects.find((p) => p.exists)?.path;
      if (last) await this.open(last);
    } catch (e) { this.failure = message(e); }
    this.ready = true;
  }

  async pickProject() {
    this.failure = '';
    try { const path = await api.pickProject(); if (path) await this.open(path); }
    catch (e) { this.failure = message(e); }
  }

  async open(path: string) {
    if (this.opening || path === this.project?.path) return;
    this.opening = true; this.failure = '';
    try {
      await this.flush();
      const project = await api.openProject(path), state = await api.getState() as Saved;
      this.epoch++;
      this.project = null;
      this.passes = []; this.plans = []; this.problems = []; this.compiled = {}; this.settings = {}; this.chains = {}; this.queue = []; this.stale = [];
      this.main = ''; this.selected = ''; this.show = null;
      this.thumbs = { ...project.thumbs };
      for (const [id, v] of Object.entries(state.settings ?? {})) this.settings[id] = { ...emptySettings(), ...v };
      this.camera = state.camera ?? startCamera();
      this.background = state.background ?? [0.08, 0.08, 0.1];
      this.spin = !!state.spin;
      this.chains = state.chains ?? {};
      this.project = project;
      const first = project.shaders.find((s) => s.id === state.main) ?? project.shaders[0];
      if (first) this.choose(first.id); else await this.rebuild();
    } catch (e) { this.failure = message(e); }
    this.opening = false;
    await this.readRecent();
  }
  private async readRecent() { try { this.recent = (await api.getProjects()).projects; } catch { /* the list stays as it was */ } }
  async forget(path: string) { await api.forgetProject(path); await this.readRecent(); }

  async restorePackages() {
    this.restoring = true; this.failure = '';
    try { this.failure = (await api.restorePackages()) ?? ''; } catch (e) { this.failure = message(e); }
    this.restoring = false;
  }

  private async refresh() {
    if (!this.project) return;
    const epoch = this.epoch, next = await api.getIndex().catch(() => null);
    if (!next || epoch !== this.epoch) return;
    const file = this.info(this.main)?.file;
    this.project = next;
    const known = new Set(next.shaders.map((s) => s.id));
    if (known.has(this.main) || (!this.main && !next.shaders.length)) {
      if (this.passes.some((p) => !known.has(p.id))) { this.passes = this.passes.filter((p) => known.has(p.id)); if (!this.passes.some((p) => p.key === this.selected)) this.selected = this.passes[0].key; this.changedList(); }
      return;
    }
    // The class on screen was renamed or deleted: the one in its file takes its place, or the first of the list.
    const next1 = next.shaders.find((s) => s.file === file) ?? next.shaders[0];
    if (next1) this.choose(next1.id); else { this.main = ''; this.passes = []; void this.rebuild(); }
  }

  /** Puts a shader of the list on screen, with the passes that were added to it before. */
  choose(id: string) {
    if (id === this.main) return;
    this.keep();
    const known = new Set(this.project!.shaders.map((x) => x.id)), saved = (this.chains[id] ?? []).filter((p) => known.has(p.id));
    this.passes = saved.some((p) => p.id === id) ? saved : [{ key: newKey(), id, enabled: true }];
    this.main = id;
    this.selected = this.passes.find((p) => p.id === id)!.key;
    this.show = null; this.gpuError = '';
    this.restart();
    this.save();
    // What is already compiled is drawn at once.
    void this.rebuild();
    void this.compileAll();
  }
  /** Only the lists with something added are worth remembering. */
  private keep() {
    if (!this.main) return;
    if (this.passes.length > 1) this.chains[this.main] = $state.snapshot(this.passes); else delete this.chains[this.main];
  }

  save() {
    if (!this.main) return;
    this.keep();
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.flush(), 400);
  }
  /** Writes now what was waiting to be saved. */
  private async flush() {
    if (!this.saveTimer || !this.project) return;
    clearTimeout(this.saveTimer); this.saveTimer = 0;
    await api.putState(this.project.path, { settings: this.settings, chains: this.chains, main: this.main, camera: this.camera, background: this.background, spin: this.spin } satisfies Saved).catch(() => {});
  }

  private async on(e: api.ServiceEvent) {
    if (!this.project) return;
    if (e.type === 'index') await this.refresh();
    else if (e.type === 'asset') {
      this.gpu?.forget(e.id); this.meshes.delete(e.id); this.dirty = true;
      await this.rebuild();
    } else if (e.type === 'changed') {
      // Shaders that are not on screen are compiled and drawn again when they are needed.
      const old = this.project.shaders.filter((s) => e.paths.includes(s.path));
      for (const s of old) if (!this.passes.some((p) => p.id === s.id)) delete this.compiled[s.id];
      this.stale = [...new Set([...this.stale, ...old.map((s) => s.id)])];
      clearTimeout(this.recompile);
      this.recompile = window.setTimeout(() => void this.compileAll().then(() => this.refreshThumbs()), 40);
    }
  }

  title(id: string): string { return this.info(id)?.name ?? id.split('|').at(-1)!.split('.').at(-1)!; }
  info(id: string) { return this.project?.shaders.find((s) => s.id === id); }
  settingsOf(pass: Pass): Settings { return this.settings[this.settingsKey(pass)] ?? emptySettings(); }
  /** The same shader twice in the list needs its own values the second time. */
  private settingsKey(pass: Pass) {
    const { id } = pass, n = this.passes.filter((p) => p.id === id).findIndex((p) => p.key === pass.key);
    return n > 0 ? `${id}#${n + 1}` : id;
  }

  /** Changes something of a pass and draws it again. */
  edit(pass: Pass, change: (s: Settings) => void) {
    const k = this.settingsKey(pass);
    if (!this.settings[k]) this.settings[k] = emptySettings();
    change(this.settings[k]);
    this.dirty = true;
    this.save();
    void this.rebuild();
  }

  add(id: string) {
    const pass = { key: newKey(), id, enabled: true };
    this.passes.push(pass);
    this.selected = pass.key; this.dirty = true;
    this.save();
    void this.compileAll();
  }
  remove(key: string) {
    const i = this.passes.findIndex((p) => p.key === key);
    this.passes.splice(i, 1);
    if (this.selected === key) this.selected = this.passes[Math.min(i, this.passes.length - 1)]?.key ?? '';
    if (this.show === key) this.show = null;
    this.changedList();
  }
  move(key: string, to: number) {
    const from = this.passes.findIndex((p) => p.key === key);
    if (from < 0 || to < 0 || to >= this.passes.length || from === to) return;
    this.passes.splice(to, 0, ...this.passes.splice(from, 1));
    this.changedList();
  }
  toggle(key: string) { const p = this.passes.find((x) => x.key === key)!; p.enabled = !p.enabled; if (this.show === key) this.show = null; this.changedList(); }
  private changedList() { this.dirty = true; this.save(); void this.rebuild(); }

  private async compileOne(id: string): Promise<Compiled> {
    const result = await api.compile(id);
    try { return { result, module: result.wgsl ? parseModule(result.wgsl) : null }; }
    catch (e) { return { result: { ...result, ok: false, problems: [{ message: String((e as Error).message), line: 1, column: 1, path: result.files[0] }] }, module: null }; }
  }

  async compileAll() {
    const ids = [...new Set(this.passes.map((p) => p.id))];
    const turn = ++this.turn, epoch = this.epoch;
    this.compiling++;
    try {
      await Promise.all(ids.map(async (id) => {
        const next = await this.compileOne(id), before = this.compiled[id];
        // A newer request is on its way: this answer may be about older code.
        if (epoch !== this.epoch || (turn !== this.turn && before)) return;
        // While the code has an error, the last version that worked stays on screen.
        this.compiled = { ...this.compiled, [id]: next.module ? next : { result: before?.module ? { ...next.result, stages: before.result.stages, hints: before.result.hints } : next.result, module: before?.module ?? null } };
        if (before?.module && next.module && before.result.hash === next.result.hash) this.compiled[id].module = before.module;
        if (before?.result.hash !== next.result.hash) this.dirty = true;
      }));
      await this.rebuild();
    } catch (e) { this.gpuError = message(e); }
    finally { this.compiling--; }
  }

  private mesh(settings: Settings, needed: Shape | 'model' | 'none'): Mesh | null {
    if (needed === 'none') return null;
    if (needed !== 'model') return shape(needed);
    const a = settings.model;
    if (!a) return null;
    const have = this.meshes.get(a.id);
    if (have) return have !== 'loading' && 'attributes' in have ? have : null;
    this.meshes.set(a.id, 'loading');
    api.model(a).then((b) => { this.meshes.set(a.id, readModel(a.id, b)); }, (e) => { this.meshes.set(a.id, { error: e.message }); })
      .finally(() => { this.imageTick++; this.dirty = true; void this.rebuild(); });
    return null;
  }
  modelState(a?: AssetRef): { mesh?: Mesh; error?: string; loading?: boolean } {
    void this.imageTick;
    const m = a && this.meshes.get(a.id);
    return !m ? {} : m === 'loading' ? { loading: true } : 'error' in m ? { error: m.error } : { mesh: m };
  }
  imageError(pass: Pass, name: string) { void this.imageTick; const t = this.settingsOf(pass).textures[name]; return t && this.gpu ? this.gpu.imageError(t) : null; }

  private items(passes: { key: string; id: string; settings: Settings }[]): PassItem[] {
    const items: PassItem[] = passes.flatMap((p) => {
      const c = this.compiled[p.id];
      if (!c?.module) return [];
      return [{ key: p.key, name: this.title(p.id), style: this.info(p.id)?.style, stages: c.result.stages, hints: c.result.hints ?? {}, module: c.module, settings: $state.snapshot(p.settings) as Settings, mesh: null }];
    });
    // The model depends on the plan and the plan on what the model has, so it is resolved twice.
    for (const item of items) {
      const s = item.settings, wanted = s.geometry === 'model' || (!s.geometry && s.model) ? 'model' as const : null;
      if (wanted) item.mesh = this.mesh(s, 'model');
    }
    for (const plan of resolve(items)) if (!plan.item.mesh || plan.geometry !== 'model') plan.item.mesh = this.mesh(plan.item.settings, plan.geometry === 'model' ? 'sphere' : plan.geometry) ?? seedMesh(plan);
    return items;
  }

  async rebuild() {
    const items = this.items(this.passes.filter((p) => p.enabled).map((p) => ({ key: p.key, id: p.id, settings: this.settingsOf(p) })));
    this.plans = resolve(items);
    if (this.preview) { this.problems = await this.preview.set(this.plans); this.gpuError = ''; this.dirty = true; }
  }

  restart() { this.clock = 0; this.frame = 0; this.angle = 0; this.preview?.reset(); this.dirty = true; }
  redraw() { this.dirty = true; }

  async attach(canvas: HTMLCanvasElement): Promise<() => void> {
    let alive = true, raf = 0, frames = 0, since = performance.now();
    try {
      this.preview = new Preview(await this.device(), canvas);
      await this.rebuild();
    } catch (e) { this.gpuError = message(e); return () => {}; }
    const loop = (now: number) => {
      if (!alive) return;
      raf = requestAnimationFrame(loop);
      const delta = Math.min(0.1, (now - this.last) / 1000);
      this.last = now;
      const run = this.playing;
      if (!run && !this.dirty) return;
      if (run) { this.clock += delta * this.speed; if (this.spin) this.angle += delta * 0.6; }
      this.dirty = false;
      this.size = [canvas.width, canvas.height];
      try { this.preview!.draw(this.view(delta * this.speed, this.clock, this.frame, this.mouse, this.camera, this.angle), this.show, [...this.background, 1]); }
      catch (e) { this.gpuError = message(e); }
      if (run) this.frame++;
      this.time = this.clock;
      if (++frames && now - since > 500) { this.fps = Math.round((frames * 1000) / (now - since)); frames = 0; since = now; }
    };
    raf = requestAnimationFrame(loop);
    return () => { alive = false; cancelAnimationFrame(raf); this.preview?.dispose(); this.preview = null; };
  }

  private view(delta: number, time: number, frame: number, mouse: number[], camera: CameraState, angle: number) {
    const e = eye(camera);
    return { time, delta, frame, mouse, model: angle ? rotationY(angle) : identity(), view: lookAt(e, camera.target), eye: e, projection: (a: number) => perspective(Math.PI / 4, a, 0.05, 200) };
  }

  private device(): Promise<Gpu> {
    return (this.starting ??= Gpu.create({ asset: api.asset, modelImage: api.modelImage, builtin: (id) => `/shaders/tex/${id}.webp` }, () => { this.starting = null; this.gpu = null; this.gpuError = 'The graphics device was lost. Leave the Shader Viewer and come back to start it again.'; })
      .then((g) => { this.gpu = g; g.onImage = () => { this.dirty = true; this.imageTick++; }; g.onError = (m) => { this.gpuError = m; }; return g; }, (e) => { this.starting = null; throw e; }));
  }
  private starting: Promise<Gpu> | null = null;

  // ---- Small images of the list ----
  private stale: string[] = [];
  /** Draws the cards whose code changed since their image was made. */
  refreshThumbs() { for (const id of this.stale) this.thumb(id); this.stale = []; }
  private queue: string[] = []; private working = false;
  thumb(id: string) {
    if (!this.queue.includes(id)) this.queue.push(id);
    if (!this.working) void this.drawThumbs();
  }
  private async drawThumbs() {
    this.working = true;
    try {
      const gpu = await this.device(), canvas = new OffscreenCanvas(480, 300);
      while (this.queue.length) {
        const id = this.queue.shift()!, epoch = this.epoch;
        const c = this.compiled[id] ?? (await this.compileOne(id).catch(() => null));
        if (epoch !== this.epoch || !c) continue;
        this.compiled = { ...this.compiled, [id]: c };
        if (!c.module) continue;
        const preview = new Preview(gpu, canvas);
        try {
          const settings = this.settings[id] ?? emptySettings();
          if ((await preview.set(resolve(this.items([{ key: 't', id, settings }])))).length) continue;
          // Two rounds, so images that were loading are there in the second.
          for (let i = 0; i < 3; i++) { preview.draw(this.view(1 / 60, 1.5 + i / 60, 90 + i, [240, 150, 0, 0], startCamera(), 0), null, [0.08, 0.08, 0.1, 1]); if (i < 2) await new Promise((r) => setTimeout(r, 60)); }
          const image = await canvas.convertToBlob({ type: 'image/webp', quality: 0.85 });
          if (epoch !== this.epoch) continue;
          await api.putThumb(id, image);
          this.thumbs[await api.sha16(id)] = Date.now();
        } finally { preview.dispose(); }
      }
    } catch { /* without WebGPU the cards keep their placeholder */ }
    this.working = false;
  }

  // ---- Pointer ----
  drag(dx: number, dy: number, move: boolean) {
    const c = this.camera;
    if (move) pan(c, dx, dy);
    else { c.yaw -= dx * 0.008; c.pitch = Math.max(-1.55, Math.min(1.55, c.pitch + dy * 0.008)); }
    this.dirty = true; this.save();
  }
  zoom(d: number) { this.camera.distance = Math.max(0.2, Math.min(100, this.camera.distance * Math.exp(d * 0.0015))); this.dirty = true; this.save(); }
  resetCamera() { this.camera = startCamera(); this.angle = 0; this.dirty = true; this.save(); }

  useModel(pass: Pass, a: AssetRef) { this.edit(pass, (s) => { s.model = a; s.geometry = 'model'; s.inputs = {}; }); }
}

/** A shader that reads its vertices from a storage buffer still needs a model to fill it. */
const seedMesh = (plan: Plan): Mesh | null => (plan.buffers.some((b) => b.fill === 'mesh') ? shape('sphere') : null);

export const viewer = new Viewer();
