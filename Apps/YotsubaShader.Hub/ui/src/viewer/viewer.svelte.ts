import * as api from './api';
import { eye, identity, lookAt, pan, perspective, rotationY, startCamera, type CameraState } from './math';
import { readModel, shape, type Mesh, type Shape } from './mesh';
import { Music, SILENCE, Webcam, type Sound } from './live';
import type { ModelView } from './overlay';
import { Gpu, Preview, Screen, Timer, type Frame, type PassProblem, type Target } from './render';
import { readClip, type Clip } from './rig';
import { emptySettings, resolve, type AssetRef, type PassItem, type Plan, type Settings } from './resolve';
import { emptyTimeline, putKey, type Timeline } from './tracks';
import { fromMusic, sourceOf, surprise, valueOf } from './values';
import { parseModule, type Module } from './wgsl';

/** One step of the image: a shader of the project. At first there is only the shader chosen in the list. */
export type Pass = { key: string; id: string; enabled: boolean };
/** How the animation of a model runs. The passes that use the same model share it, so they never come apart. */
export type Playback = { clip: number; speed: number; paused: boolean };
type Compiled = { result: api.CompileResult; module: Module | null; error?: string };

/** What makes a shader look different without changing what it is drawn on. */
const LOOK = ['values', 'sources', 'textures', 'samplers', 'timeline', 'blend', 'cull'] as const;
type Look = Pick<Settings, (typeof LOOK)[number]>;
export type Variant = { id: string; name: string; look: Look };
/** What is on the other side of the line: a variant of a shader of the image, its values in the code, or another shader. */
export type Compare = { kind: 'variant'; shader: string; variant: string } | { kind: 'code'; shader: string } | { kind: 'shader'; shader: string };
export type Surroundings = { asset: AssetRef; background: boolean; turn: number; power: number };
export type Song = { asset: AssetRef; volume: number };
export type Lens = { x: number; y: number; side: number; pixels: Float32Array };

type Saved = Partial<{ variants: Record<string, Variant[]>; environment: Surroundings; music: Song; settings: Record<string, Settings>; chains: Record<string, Pass[]>; main: string; camera: CameraState; background: [number, number, number]; spin: boolean; animations: Record<string, Playback> }>;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const newKey = () => Math.random().toString(36).slice(2, 8);

class Viewer {
  /** The project that is open, and the ones opened before. */
  project = $state.raw<api.ProjectInfo | null>(null);
  recent = $state.raw<api.RecentProject[]>([]);
  /** The 3D models used before, in this project or in another one. */
  models = $state.raw<api.RecentModel[]>([]);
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

  /** By model. A clip of -1 is the model without animation. */
  playbacks = $state<Record<string, Playback>>({});
  poseTimes = $state<Record<string, number>>({});

  variants = $state<Record<string, Variant[]>>({});
  /** The variant each shader has on, by the place where its values are kept. */
  private worn = $state<Record<string, string>>({});
  private undone = $state.raw<{ key: string; look: Look }[]>([]);
  compare = $state.raw<Compare | null>(null);
  /** Where the line is, from 0 to 1. */
  line = $state(0.5);
  modelView = $state<ModelView>('shader');
  lens = $state(false);
  lensPixels = $state.raw<Lens | null>(null);
  /** Milliseconds of the graphics card, by pass. Null when it cannot measure them. */
  gpuTimes = $state.raw<Map<string, number> | null>(null);

  environment = $state<Surroundings | null>(null);
  environments = $state.raw<api.RecentModel[]>([]);
  music = $state<Song | null>(null);
  song = $state.raw<Music | null>(null);
  songTime = $state(0);
  songPlaying = $state(false);
  usesMusic = $state(false);
  usesCamera = $state(false);
  cameraOn = $state(false);
  /** While a video is made the preview rests. */
  busy = false;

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
  private other: Preview | null = null;
  private screen: Screen | null = null;
  private timer: Timer | null = null;
  private image: Target | null = null;
  private webcam: Webcam | null = null;
  private sound: Sound = SILENCE; private pixels = new Uint8Array(4096);
  /** The point of the image under the magnifier, in pixels of the canvas. */
  private spot: [number, number] | null = null;
  private meshes = new Map<string, Mesh | 'loading' | { error: string }>();
  private clips = new WeakMap<Mesh, Map<number, Clip | 'loading' | 'failed'>>();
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
      await Promise.all([this.readModels(), this.readEnvironments()]);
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
      this.main = ''; this.selected = ''; this.show = null; this.compare = null; this.worn = {}; this.undone = [];
      this.thumbs = { ...project.thumbs };
      for (const [id, v] of Object.entries(state.settings ?? {})) this.settings[id] = { ...emptySettings(), ...v };
      this.camera = state.camera ?? startCamera();
      this.background = state.background ?? [0.08, 0.08, 0.1];
      this.spin = !!state.spin;
      this.chains = state.chains ?? {};
      this.playbacks = state.animations ?? {}; this.poseTimes = {};
      this.variants = state.variants ?? {};
      this.closeSong(); this.music = state.music ?? null;
      this.environment = state.environment ?? null; void this.loadEnvironment();
      this.project = project;
      const first = project.shaders.find((s) => s.id === state.main) ?? project.shaders[0];
      if (first) this.choose(first.id); else await this.rebuild();
    } catch (e) { this.failure = message(e); }
    this.opening = false;
    await this.readRecent();
  }
  private async readRecent() { try { this.recent = (await api.getProjects()).projects; } catch { /* the list stays as it was */ } }
  async readEnvironments() { try { this.environments = await api.getEnvironments(); } catch { /* the list stays as it was */ } }
  private async readModels() { try { this.models = await api.getModels(); } catch { /* the list stays as it was */ } }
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
    this.show = null; this.gpuError = ''; this.undone = [];
    if (this.compare && this.compare.kind !== 'shader') this.compare = null;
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
    await api.putState(this.project.path, { settings: this.settings, chains: this.chains, main: this.main, camera: this.camera, background: this.background, spin: this.spin, animations: this.playbacks, variants: this.variants, environment: this.environment ?? undefined, music: this.music ?? undefined } satisfies Saved).catch(() => {});
  }

  private async on(e: api.ServiceEvent) {
    if (!this.project) return;
    if (e.type === 'index') await this.refresh();
    else if (e.type === 'asset') {
      this.gpu?.forget(e.id); this.meshes.delete(e.id); this.dirty = true;
      if (e.id === this.environment?.asset.id) { this.loadedEnvironment = ''; void this.loadEnvironment(); }
      if (e.id === this.music?.asset.id) this.closeSong();
      await this.rebuild();
    } else if (e.type === 'changed') {
      // Shaders that are not on screen are compiled and drawn again when they are needed.
      const old = this.project.shaders.filter((s) => e.paths.includes(s.path));
      for (const s of old) if (!this.onScreen().includes(s.id)) delete this.compiled[s.id];
      this.stale = [...new Set([...this.stale, ...old.map((s) => s.id)])];
      clearTimeout(this.recompile);
      this.recompile = window.setTimeout(() => void this.compileAll().then(() => this.refreshThumbs()), 40);
    }
  }

  title(id: string): string { return this.info(id)?.name ?? id.split('|').at(-1)!.split('.').at(-1)!; }
  info(id: string) { return this.project?.shaders.find((s) => s.id === id); }
  settingsOf(pass: Pass): Settings { return this.settings[this.settingsKey(pass)] ?? emptySettings(); }
  /** The same shader twice in the list needs its own values the second time. */
  private settingsKey(pass: Pass, list = this.passes) {
    const { id } = pass, n = list.filter((p) => p.id === id).findIndex((p) => p.key === pass.key);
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
    const i = this.passes.findIndex((p) => p.key === key), gone = this.settingsOf(this.passes[i]).output, before = this.passes[i - 1];
    // Whoever read the scene from this pass now reads it from the pass before, which drew in the same scene.
    if (before && (gone === 'deep' || gone === 'over')) for (const p of this.passes) for (const t of Object.values(this.settingsOf(p).textures)) {
      if (t.kind === 'pass' && t.key === key && (gone === 'deep' || !t.target)) t.key = before.key;
    }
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

  /** The shaders of the image, and of the other side of the line. */
  private onScreen() { return [...new Set([...this.passes, ...(this.compare?.kind === 'shader' ? this.chainOf(this.compare.shader) : [])].map((p) => p.id))]; }
  private chainOf(id: string): Pass[] {
    const known = new Set(this.project?.shaders.map((s) => s.id)), saved = id === this.main ? this.passes : this.chains[id]?.filter((p) => known.has(p.id)) ?? [];
    return saved.some((p) => p.id === id) ? saved : [{ key: `solo:${id}`, id, enabled: true }];
  }
  /** Leaves a shader ready to be shown without a wait. */
  async prepare(id: string) {
    const epoch = this.epoch;
    if (this.compiled[id]) return;
    const c = await this.compileOne(id).catch(() => null);
    if (c && epoch === this.epoch && !this.compiled[id]) this.compiled = { ...this.compiled, [id]: c };
  }

  async compileAll() {
    const ids = this.onScreen();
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
    api.model(a).then((b) => { this.meshes.set(a.id, readModel(a.id, b)); void this.readModels(); }, (e) => { this.meshes.set(a.id, { error: e.message }); })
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
    for (const plan of resolve(items, !!this.environment)) if (!plan.item.mesh || plan.geometry !== 'model') plan.item.mesh = this.mesh(plan.item.settings, plan.geometry === 'model' ? 'sphere' : plan.geometry) ?? seedMesh(plan);
    return items;
  }

  async rebuild() {
    const items = this.items(this.passes.filter((p) => p.enabled).map((p) => ({ key: p.key, id: p.id, settings: this.settingsOf(p) })));
    this.plans = resolve(items, !!this.environment);
    const others = this.compare ? resolve(this.items(this.otherPasses(this.compare)), !!this.environment) : [];
    this.listen([...this.plans, ...others]);
    if (this.preview) {
      const [problems] = await Promise.all([this.preview.set(this.plans), this.compare ? (this.other ??= new Preview(this.preview.gpu)).set(others) : null]);
      this.problems = problems; this.gpuError = ''; this.dirty = true;
    }
    if (!this.compare) { this.other?.dispose(); this.other = null; }
  }
  private otherPasses(c: Compare): { key: string; id: string; settings: Settings }[] {
    if (c.kind === 'shader') { const list = this.chainOf(c.shader); return list.filter((p) => p.enabled).map((p) => ({ key: p.key, id: p.id, settings: this.settings[this.settingsKey(p, list)] ?? emptySettings() })); }
    const look = c.kind === 'code' ? bare() : this.variants[c.shader]?.find((v) => v.id === c.variant)?.look;
    return this.passes.filter((p) => p.enabled).map((p) => ({ key: p.key, id: p.id, settings: p.id === c.shader && look ? wear($state.snapshot(this.settingsOf(p)) as Settings, look) : this.settingsOf(p) }));
  }
  setCompare(c: Compare | null) { this.compare = c; this.line = 0.5; this.dirty = true; if (c?.kind === 'shader') void this.compileAll(); else void this.rebuild(); }

  // ---- Variants ----
  /** Puts the values of a variant in a pass. */
  wearVariant(pass: Pass, v: Variant) { this.worn[this.settingsKey(pass)] = v.id; this.edit(pass, (s) => { wear(s, $state.snapshot(v.look) as Look); }); }
  saveVariant(pass: Pass, name: string) {
    const v: Variant = { id: newKey(), name, look: lookOf($state.snapshot(this.settingsOf(pass)) as Settings) };
    // `??=` would give the list before Svelte watches it.
    if (!this.variants[pass.id]) this.variants[pass.id] = [];
    this.variants[pass.id].push(v);
    this.worn[this.settingsKey(pass)] = v.id; this.save();
  }
  updateVariant(pass: Pass, v: Variant) { v.look = lookOf($state.snapshot(this.settingsOf(pass)) as Settings); this.save(); this.dirty = true; if (this.compare) void this.rebuild(); }
  renameVariant(v: Variant, name: string) { if (name.trim()) { v.name = name.trim(); this.save(); } }
  dropVariant(pass: Pass, v: Variant) {
    this.variants[pass.id] = this.variants[pass.id].filter((x) => x.id !== v.id);
    if (this.compare?.kind === 'variant' && this.compare.variant === v.id) this.setCompare(null);
    this.save();
  }
  /** The variant a pass has on, and whether something changed since. */
  variantOf(pass: Pass): { variant: Variant; changed: boolean } | null {
    const variant = this.variants[pass.id]?.find((v) => v.id === this.worn[this.settingsKey(pass)]);
    return variant ? { variant, changed: JSON.stringify(lookOf(this.settingsOf(pass))) !== JSON.stringify(lookOf(variant.look as Settings)) } : null;
  }

  /** Moves the values set by hand at random. What it was can be brought back. */
  surprise(pass: Pass) {
    const plan = this.plans.find((p) => p.item.key === pass.key);
    if (!plan) return;
    const before = lookOf($state.snapshot(this.settingsOf(pass)) as Settings), next: Record<string, number[]> = {};
    for (const [global, list] of plan.leaves) for (const l of list) {
      const hint = plan.item.hints[l.name], s = plan.item.settings;
      if (sourceOf(l, hint, s) !== 'manual' || s.timeline?.tracks[l.path] || !plan.item.module.entries.some((e) => e.uses.has(global))) continue;
      const v = surprise(l, hint, valueOf(l, hint, s, 0));
      if (v) next[l.path] = v;
    }
    if (!Object.keys(next).length) return;
    this.undone = [...this.undone.slice(-29), { key: pass.key, look: before }];
    this.edit(pass, (s) => { Object.assign(s.values, next); });
  }
  canUndo(pass: Pass) { return this.undone.some((u) => u.key === pass.key); }
  undoSurprise(pass: Pass) {
    const i = this.undone.map((u) => u.key).lastIndexOf(pass.key);
    if (i < 0) return;
    const { look } = this.undone[i];
    this.undone = this.undone.filter((_, k) => k !== i);
    this.edit(pass, (s) => { wear(s, look); });
  }

  // ---- Uniforms that change with time ----
  /** Changes the timeline of a pass; one without keys goes away. */
  editTimeline(pass: Pass, change: (t: Timeline) => void) {
    this.edit(pass, (s) => {
      if (!s.timeline) s.timeline = emptyTimeline();
      const t = s.timeline;
      change(t);
      if (!Object.keys(t.tracks).length) delete s.timeline;
    });
  }
  /** Writes a value: in a key at this moment when the uniform has keys, or for always. */
  setValue(pass: Pass, path: string, v: number[]) {
    this.edit(pass, (s) => { if (s.timeline?.tracks[path]) { this.playing = false; putKey(s.timeline, path, this.time, v); } else s.values[path] = v; });
  }
  seek(time: number) { this.clock = Math.max(0, time); this.time = this.clock; this.dirty = true; }

  // ---- What comes from outside ----
  private loadedEnvironment = '';
  async loadEnvironment() {
    const e = this.environment;
    try {
      const gpu = await this.device();
      if (!e) { gpu.setEnvironment(null); this.loadedEnvironment = ''; }
      else if (this.loadedEnvironment !== e.asset.id) {
        this.loadedEnvironment = e.asset.id;
        const bytes = new Uint8Array(await (await api.asset(e.asset)).arrayBuffer());
        if (this.environment?.asset.id !== e.asset.id) return;
        gpu.setEnvironment(bytes);
      }
      if (this.environment) gpu.environment?.bake(this.environment.turn, this.environment.power);
    } catch (x) { this.failure = `The environment could not be used: ${message(x)}`; this.environment = null; this.gpu?.setEnvironment(null); this.loadedEnvironment = ''; }
    await this.rebuild();
  }
  setEnvironment(change: Partial<Surroundings> | null) {
    this.environment = change && { background: true, turn: 0, power: 1, ...this.environment, ...change } as Surroundings;
    this.save(); void this.loadEnvironment();
  }
  /** One of the list. When its file is gone it leaves the list. */
  async useRecentEnvironment(id: string, name: string): Promise<string | null> {
    const a = await api.recentEnvironment(id);
    await this.readEnvironments();
    if (a) { this.setEnvironment({ asset: a }); return null; }
    return `${name} is no longer where it was, so it left the list.`;
  }

  /** Turns on what the passes need: the song and the webcam. */
  private listen(plans: Plan[]) {
    const kinds = new Set(plans.flatMap((p) => [...p.textures.values()].map((t) => t.kind)));
    this.usesCamera = kinds.has('camera');
    this.usesMusic = kinds.has('music') || plans.some((p) => [...p.leaves.values()].flat().some((l) => fromMusic(sourceOf(l, p.item.hints[l.name], p.item.settings))));
    if (this.usesMusic && this.music && !this.song) void this.loadSong();
    if (!this.usesMusic) this.song?.pause();
    if (!this.usesCamera) this.closeCamera(); else if (this.cameraOn && !this.webcam) void this.openCamera();
  }
  private loadingSong = false;
  private async loadSong() {
    const m = this.music;
    if (!m || this.loadingSong) return;
    this.loadingSong = true;
    try {
      const song = await Music.load(await (await api.asset(m.asset)).arrayBuffer());
      if (this.music?.asset.id !== m.asset.id) { song.close(); return; }
      song.volume = m.volume; this.song = song; this.songPlaying = true; this.dirty = true;
    } catch (e) { this.failure = message(e); this.music = null; this.save(); }
    finally { this.loadingSong = false; }
  }
  private closeSong() { this.song?.close(); this.song = null; this.songPlaying = false; this.songTime = 0; }
  useSong(asset: AssetRef) { this.closeSong(); this.music = { volume: 0.7, ...this.music, asset }; this.save(); if (this.usesMusic) void this.loadSong(); }
  setVolume(v: number) { if (!this.music) return; this.music.volume = v; if (this.song) this.song.volume = v; this.save(); }
  seekSong(t: number) { this.song?.seek(t); this.songTime = t; this.dirty = true; }
  /** The page can only make noise after a click. */
  wake() { if (this.song?.waiting) this.song.play(); }

  private openingCamera = false;
  async openCamera() {
    this.cameraOn = true;
    if (this.webcam || this.openingCamera) return;
    this.openingCamera = true;
    try { const cam = await Webcam.open(); if (this.usesCamera && this.preview) { this.webcam = cam; this.dirty = true; } else cam.close(); }
    catch (e) { this.cameraOn = false; this.failure = message(e); }
    finally { this.openingCamera = false; }
  }
  private closeCamera() { this.webcam?.close(); this.webcam = null; }

  /** Reads the song and the webcam into their textures. */
  private hear(run: boolean) {
    const { song, webcam, gpu } = this;
    if (webcam && gpu) gpu.look(webcam);
    if (!song || !gpu || !this.usesMusic) { this.sound = SILENCE; return; }
    if (run && this.songPlaying) { if (!song.playing) song.play(); } else if (song.playing) song.pause();
    this.songTime = song.position;
    this.sound = song.analyse(song.position, this.pixels);
    gpu.hear(this.pixels);
  }

  // ---- Magnifier ----
  point(at: [number, number] | null) { this.spot = at; if (!at) this.lensPixels = null; this.dirty = true; }
  private async readLens() {
    const { spot, screen, image, size } = this;
    if (!spot || !screen || !image) return;
    const x = Math.min(image.width - 1, Math.floor((spot[0] / size[0]) * image.width)), y = Math.min(image.height - 1, Math.floor((spot[1] / size[1]) * image.height));
    const got = await screen.read(image, x, y, 5).catch(() => null);
    if (got && this.spot) this.lensPixels = { x, y, ...got };
  }

  /** What a recording needs to draw the scene by itself, moment by moment. */
  async scene() {
    const gpu = await this.device(), { plans, camera, playing } = this, mouse = [...this.mouse], size = this.size, start = { ...this.poseTimes }, angle = this.angle;
    return {
      gpu, plans, song: this.usesMusic ? this.song : null, songTime: this.song?.position ?? 0, time: this.clock, angle, playing,
      sky: !!this.environment?.background, background: [...this.background] as number[],
      /** `seconds` since the model animations started; null leaves them as they are now. */
      frame: (time: number, delta: number, index: number, turn: number, width: number, seconds: number | null, sound: Sound): Frame => ({
        ...this.view(delta, time, index, mouse.map((m) => (m * width) / Math.max(1, size[0])), camera, turn), sound,
        pose: (mesh: Mesh) => { const { clip, speed, paused } = this.playbackOf(mesh), duration = mesh.rig!.clips[clip]?.duration ?? 0; return { clip: this.clipOf(mesh, clip), time: seconds === null || paused || !duration ? start[mesh.id] ?? 0 : (seconds * speed) % duration }; },
      }),
    };
  }

  restart() { this.clock = 0; this.frame = 0; this.angle = 0; this.poseTimes = {}; this.preview?.reset(); this.other?.reset(); this.dirty = true; }
  redraw() { this.dirty = true; }

  async attach(canvas: HTMLCanvasElement): Promise<() => void> {
    let alive = true, raf = 0, frames = 0, since = performance.now();
    try {
      const gpu = await this.device();
      this.preview = new Preview(gpu); this.screen = new Screen(gpu, canvas);
      this.timer ??= Timer.of(gpu); this.gpuTimes = this.timer && new Map();
      await this.rebuild();
    } catch (e) { this.gpuError = message(e); return () => {}; }
    const loop = (now: number) => {
      if (!alive) return;
      raf = requestAnimationFrame(loop);
      const delta = Math.min(0.1, (now - this.last) / 1000);
      this.last = now;
      const run = this.playing;
      if (this.busy) return;
      this.hear(run);
      // The webcam moves although the time is stopped.
      if (!run && !this.dirty && !this.webcam) return;
      if (run) { this.clock += delta * this.speed; this.advance(delta * this.speed); if (this.spin) this.angle += delta * 0.6; }
      this.dirty = false;
      this.size = [canvas.width, canvas.height];
      try {
        const clear = [...this.background, 1], sky = !!this.environment?.background, view = this.modelView, viewOf = this.plans.some((p) => p.item.key === this.selected) ? this.selected : this.plans[0]?.item.key;
        const now = this.view(delta * this.speed, this.clock, this.frame, this.mouse, this.camera, this.angle), { width, height } = canvas;
        const other = this.other && this.compare ? this.other.draw(now, width, height, { clear, sky }) : null;
        this.image = this.preview!.draw(now, width, height, { show: this.show, clear, sky, timer: this.timer, view, viewOf });
        this.screen!.show(this.image, clear, other, this.line);
        if (this.lens) void this.readLens();
      } catch (e) { this.gpuError = message(e); }
      if (run) this.frame++;
      this.time = this.clock;
      if (++frames && now - since > 500) { this.fps = Math.round((frames * 1000) / (now - since)); frames = 0; since = now; if (this.timer) this.gpuTimes = new Map(this.timer.times); }
    };
    raf = requestAnimationFrame(loop);
    return () => { alive = false; cancelAnimationFrame(raf); this.preview?.dispose(); this.other?.dispose(); this.screen?.dispose(); this.preview = this.other = this.screen = this.image = null; this.song?.pause(); this.closeCamera(); };
  }

  // ---- Animations of the models ----
  playbackOf(mesh: Mesh): Playback {
    const p = this.playbacks[mesh.id] ?? { clip: 0, speed: 1, paused: false };
    // The file may have fewer animations than when this was saved.
    return p.clip < mesh.rig!.clips.length ? p : { ...p, clip: 0 };
  }
  setPlayback(mesh: Mesh, change: Partial<Playback>) { this.playbacks[mesh.id] = { ...this.playbackOf(mesh), ...change }; this.dirty = true; this.save(); }
  private advance(seconds: number) {
    for (const mesh of new Set(this.plans.flatMap((p) => (p.item.mesh?.rig ? [p.item.mesh] : [])))) {
      const { clip, speed, paused } = this.playbackOf(mesh), duration = mesh.rig!.clips[clip]?.duration ?? 0;
      if (!paused && duration > 0 && this.clipOf(mesh, clip)) this.poseTimes[mesh.id] = ((this.poseTimes[mesh.id] ?? 0) + seconds * speed) % duration;
    }
  }
  /** The keys of an animation, or null while they are on their way. */
  private clipOf(mesh: Mesh, index: number): Clip | null {
    if (index < 0) return null;
    let all = this.clips.get(mesh);
    if (!all) this.clips.set(mesh, (all = new Map()));
    const have = all.get(index);
    if (have) return typeof have === 'string' ? null : have;
    const known = all;
    known.set(index, 'loading');
    api.animation(mesh.id, index).then((b) => { known.set(index, readClip(b)); this.dirty = true; }, (e) => { known.set(index, 'failed'); this.failure = message(e); });
    return null;
  }

  private view(delta: number, time: number, frame: number, mouse: number[], camera: CameraState, angle: number, still = false): Frame {
    const e = eye(camera);
    return { time, delta, frame, mouse, sound: still ? SILENCE : this.sound, model: angle ? rotationY(angle) : identity(), view: lookAt(e, camera.target), eye: e, projection: (a: number) => perspective(Math.PI / 4, a, 0.05, 200),
      // The small images of the list always show the same moment.
      pose: (mesh: Mesh) => { const { clip } = this.playbackOf(mesh); return { clip: this.clipOf(mesh, clip), time: still ? (mesh.rig!.clips[clip]?.duration ?? 0) / 4 : this.poseTimes[mesh.id] ?? 0 }; } };
  }

  private device(): Promise<Gpu> {
    return (this.starting ??= Gpu.create({ asset: api.asset, modelImage: api.modelImage, builtin: (id) => `/shaders/tex/${id}.webp` }, () => { this.starting = null; this.gpu = null; this.timer = null; this.loadedEnvironment = ''; this.gpuError = 'The graphics device was lost. Leave the Shader Viewer and come back to start it again.'; })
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
      let screen: Screen | null = null;
      while (this.queue.length) {
        const id = this.queue.shift()!, epoch = this.epoch;
        const c = this.compiled[id] ?? (await this.compileOne(id).catch(() => null));
        if (epoch !== this.epoch || !c) continue;
        this.compiled = { ...this.compiled, [id]: c };
        if (!c.module) continue;
        const preview = new Preview(gpu); screen ??= new Screen(gpu, canvas);
        try {
          const settings = this.settings[id] ?? emptySettings();
          if ((await preview.set(resolve(this.items([{ key: 't', id, settings }]), !!this.environment))).length) continue;
          // Two rounds, so images that were loading are there in the second.
          for (let i = 0; i < 3; i++) { const clear = [0.08, 0.08, 0.1, 1]; screen.show(preview.draw(this.view(1 / 60, 1.5 + i / 60, 90 + i, [240, 150, 0, 0], startCamera(), 0, true), 480, 300, { clear }), clear); if (i < 2) await new Promise((r) => setTimeout(r, 60)); }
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

  useModel(pass: Pass, a: AssetRef) {
    // One that could not be read before gets another chance.
    const old = this.meshes.get(a.id);
    if (old && old !== 'loading' && 'error' in old) this.meshes.delete(a.id);
    this.edit(pass, (s) => { if (s.model?.id !== a.id) s.inputs = {}; s.model = a; s.geometry = 'model'; });
  }
  /** A model of the list. When its file is gone it leaves the list, and the shaders that had it go back to a shape. */
  async useRecentModel(pass: Pass, m: { id: string; name: string }): Promise<string | null> {
    const a = await api.recentModel(m.id);
    if (a) { this.useModel(pass, a); return null; }
    this.meshes.delete(m.id);
    for (const s of Object.values(this.settings)) if (s.model?.id === m.id) { delete s.model; if (s.geometry === 'model') delete s.geometry; s.inputs = {}; }
    this.dirty = true; this.save();
    await Promise.all([this.readModels(), this.rebuild()]);
    return `${m.name} is no longer where it was, so it left the list.`;
  }
}

const bare = (): Look => ({ values: {}, sources: {}, textures: {}, samplers: {} });
const lookOf = (s: Settings): Look => Object.fromEntries(LOOK.flatMap((k) => (s[k] === undefined ? [] : [[k, s[k]]]))) as Look;
function wear(s: Settings, look: Look): Settings { for (const k of LOOK) delete s[k]; return Object.assign(s, $state.snapshot(look)); }

/** A shader that reads its vertices from a storage buffer still needs a model to fill it. */
const seedMesh = (plan: Plan): Mesh | null => (plan.buffers.some((b) => b.fill === 'mesh') ? shape('sphere') : null);

export const viewer = new Viewer();
