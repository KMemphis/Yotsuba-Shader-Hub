<script lang="ts">
  import { viewer, type Pass } from './viewer.svelte';
  import { assetUrl, pickFile, upload } from './api';
  import { CONSTANTS, SHAPES, shape } from './mesh';
  import type { Blend, BufferFill, Convention, Geometry, SamplerChoice, Settings, TextureSource } from './resolve';
  import { elements } from './wgsl';
  import Control from './Control.svelte';

  let { pass }: { pass: Pass } = $props();
  const settings = $derived(viewer.settingsOf(pass));
  const plan = $derived(viewer.plans.find((p) => p.item.key === pass.key));
  const edit = (change: (s: Settings) => void) => viewer.edit(pass, change);
  let failed = $state('');

  const leaves = $derived(plan ? [...plan.leaves.values()].flat() : []);
  const hasMatrix = $derived(leaves.some((l) => l.type.kind === 'mat'));
  const model = $derived(viewer.modelState(settings.model));
  const mesh = $derived(plan?.geometry === 'model' ? model.mesh : plan && plan.geometry !== 'none' ? shape(plan.geometry) : undefined);
  const feeders = $derived(plan ? plan.buffers.flatMap((b) => { const of = elements(b.global.type)?.of; return of?.kind === 'struct' ? of.members.map((m) => ({ id: `@${b.global.name}.${m.name}`, label: `${b.global.label}.${m.name}` })) : []; }) : []);
  const samplers = $derived(plan ? plan.item.module.globals.filter((g) => g.kind === 'sampler') : []);
  const usesModel = $derived(!!plan && (plan.inputs.some((i) => !i.source.startsWith('@')) || plan.buffers.some((b) => b.fill === 'mesh')));
  const channels = $derived([...new Set((model.mesh?.materials ?? []).flatMap((m) => Object.keys(m.images)))]);

  const type = (t: { kind: string; n?: number; comp?: string }) => (t.kind === 'vec' ? `${t.comp === 'f32' ? 'float' : t.comp === 'i32' ? 'int' : 'uint'}${t.n}` : t.comp === 'f32' ? 'float' : t.comp === 'i32' ? 'int' : 'uint');
  const ATTRIBUTE: Record<string, string> = { POSITION: 'Position', NORMAL: 'Normal', TANGENT: 'Tangent', BITANGENT: 'Bitangent', TEXCOORD_0: 'UV 1', TEXCOORD_1: 'UV 2', TEXCOORD_2: 'UV 3', COLOR_0: 'Color', JOINTS_0: 'Joints', WEIGHTS_0: 'Weights' };
  const attributes = $derived(mesh ? [...mesh.attributes.keys(), ...(mesh.attributes.has('TANGENT') && mesh.attributes.has('NORMAL') ? ['BITANGENT'] : [])] : []);

  async function chooseModel() {
    failed = '';
    try { const a = await pickFile('model'); if (a) viewer.useModel(pass, a); }
    catch (e) { failed = (e as Error).message; }
  }
  /** The models used before and, if it is not one of them, the one this shader has. */
  const models = $derived(settings.model && !viewer.models.some((m) => m.id === settings.model!.id) ? [{ ...settings.model, folder: '' }, ...viewer.models] : viewer.models);
  const shapeNow = $derived(plan?.geometry === 'model' && settings.model ? `model:${settings.model.id}` : plan?.geometry);
  async function chooseShape(e: Event & { currentTarget: HTMLSelectElement }) {
    const v = e.currentTarget.value;
    // The list goes on showing what is on screen until the model is ready, or if it cannot be used.
    e.currentTarget.value = shapeNow ?? '';
    failed = '';
    if (v === 'pick') return chooseModel();
    const m = v.startsWith('model:') && models.find((x) => `model:${x.id}` === v);
    if (!m) { edit((s) => { s.geometry = v as Geometry; }); return; }
    try { failed = (await viewer.useRecentModel(pass, m)) ?? ''; } catch (x) { failed = (x as Error).message; }
  }
  async function chooseImage(name: string, file?: File) {
    failed = '';
    try {
      const a = file ? await upload(file) : await pickFile('image');
      if (a) edit((s) => { s.textures[name] = { kind: 'asset', asset: a, flip: s.textures[name]?.flip }; });
    } catch (e) { failed = (e as Error).message; }
  }
  const encode = (t: TextureSource) => (t.kind === 'pass' ? `pass:${t.key}:${t.target ?? 0}` : t.kind === 'builtin' ? `builtin:${t.id}` : t.kind === 'model' ? `model:${t.channel}` : t.kind);
  function chooseTexture(name: string, value: string) {
    if (value === 'pick') { void chooseImage(name); return; }
    if (value === 'camera') void viewer.openCamera();
    edit((s) => {
      const [kind, id, target] = value.split(':'), flip = s.textures[name]?.flip, base = flip === undefined ? {} : { flip };
      if (kind === 'auto') delete s.textures[name];
      else if (kind === 'previous') s.textures[name] = { kind, ...base };
      else if (kind === 'pass') s.textures[name] = { kind, key: id, target: +target, ...base };
      else if (kind === 'model') s.textures[name] = { kind, channel: id, ...base };
      else if (kind === 'environment' || kind === 'music' || kind === 'camera') s.textures[name] = { kind, ...base };
      else if (kind === 'builtin') s.textures[name] = { kind, id, ...base };
    });
  }
  const BUILTIN = [{ id: 'grid', label: 'Grid' }, { id: 'marble', label: 'Marble' }, { id: 'red-brick', label: 'Red brick' }, { id: 'red-brick-height', label: 'Red brick, height' }, { id: 'noise', label: 'Noise' }, { id: 'white', label: 'White' }, { id: 'black', label: 'Black' }, { id: 'flat-normal', label: 'Flat normal map' }];
  const sampler = (n: string): SamplerChoice => settings.samplers[n] ?? { filter: 'linear', wrap: plan && plan.geometry !== 'none' && plan.geometry !== 'quad' ? 'repeat' : 'clamp-to-edge' };
  const optional = <K extends keyof Settings>(k: K, v: string, value: Settings[K]) => edit((s) => { if (v === '') delete s[k]; else s[k] = value; });
  /** The buffers with whole numbers that a compute shader writes: any of them can say how much to draw. */
  const counts = $derived(!plan ? [] : viewer.plans.filter((p) => p.index <= plan!.index).flatMap((p) => p.buffers.filter((b) => !b.from && b.global.writable && b.stride === 4 && /u32|i32/.test(JSON.stringify(b.global.type))).map((b) => ({ key: p.item.key, name: p.item.name, label: b.global.label }))));
  const whole = (e: Event) => { const n = (e.currentTarget as HTMLInputElement).valueAsNumber; return Number.isFinite(n) ? Math.max(1, Math.round(n)) : undefined; };
</script>

{#if failed}<p class="note bad">{failed}</p>{/if}
{#if plan}
<div class="columns">
  {#if usesModel}
    <section data-name="Model">
      <h3>Model</h3>
      <div class="row"><label for="geometry">Shape</label>
        <select id="geometry" class="wide" value={shapeNow} onchange={chooseShape}>
          <optgroup label="Shapes">{#each SHAPES as s}<option value={s.id}>{s.label}</option>{/each}</optgroup>
          {#if models.length}<optgroup label="Your 3D models">{#each models as m (m.id)}<option value={`model:${m.id}`}>{m.name}{m.folder && models.some((x) => x !== m && x.name === m.name) ? ` · ${m.folder}` : ''}</option>{/each}</optgroup>{/if}
          <option value="pick">3D model from a file…</option>
        </select>
      </div>
      <button class="file" onclick={chooseModel}>{settings.model ? 'Choose another 3D model' : 'Choose a 3D model'}</button>
      {#if model.loading}<p class="hint">Reading {settings.model?.name}</p>{/if}
      {#if model.error}<p class="hint bad">{model.error}</p>{/if}
      {#if mesh}<p class="hint">{mesh.vertices.toLocaleString('en')} vertices, {(mesh.indices.length / 3).toLocaleString('en')} triangles{#if mesh.materials.length}, {mesh.materials.length} materials{/if}{#if mesh.rig}, {mesh.rig.clips.length} {mesh.rig.clips.length === 1 ? 'animation' : 'animations'}{/if}</p>{/if}
      {#each plan.bones as b}
        <p class="hint">{b.label} receives the matrices of the bones, so this shader moves the vertices itself.{#if mesh?.rig && b.length && mesh.rig.palette.length > b.length} <span class="bad">The model needs {mesh.rig.palette.length} and {b.label} has {b.length}.</span>{/if}</p>
      {/each}
      {#if plan.inputs.length}
        <h4>Vertex inputs</h4>
        {#each plan.inputs as i (i.param.name)}
          <div class="row"><label for={`in-${i.param.name}`} title={i.semantic ? `${i.label} (${i.semantic})` : i.label}>{i.label} <small>{type(i.type as never)}</small></label>
            <select id={`in-${i.param.name}`} class="wide" value={i.source} onchange={(e) => { const v = e.currentTarget.value; edit((s) => { s.inputs[i.param.name] = v; }); }}>
              <optgroup label="From the model">{#each attributes as a}<option value={a}>{ATTRIBUTE[a] ?? a} · {mesh?.attributes.get(a)?.size ?? 3} values</option>{/each}
                {#if !i.source.startsWith('@') && !i.source.startsWith('=') && !attributes.includes(i.source)}<option value={i.source}>{ATTRIBUTE[i.source] ?? i.source} · not in this model</option>{/if}</optgroup>
              {#if feeders.length}<optgroup label="From a buffer">{#each feeders as f}<option value={f.id}>{f.label}</option>{/each}</optgroup>{/if}
              <optgroup label="Constant">{#each CONSTANTS as c}<option value={c.id}>{c.label}</option>{/each}</optgroup>
            </select>
          </div>
        {/each}
        {#if Object.keys(settings.inputs).length}<button class="link" onclick={() => edit((s) => { s.inputs = {}; })}>Match the inputs again</button>{/if}
      {/if}
    </section>
  {/if}

  {#if leaves.length}
    <section data-name="Uniforms" class="uniform-column" class:double={leaves.length > 8}>
      <h3>Uniforms</h3>
      <div class="uniforms">
      {#each [...plan.leaves] as [name, list] (name)}{#each list as l (l.path)}<Control {pass} leaf={l} hint={plan.item.hints[l.name]} unused={!plan.item.module.entries.some((e) => e.uses.has(name))} {settings} {edit} />{/each}{/each}
      </div>
      {#if hasMatrix}
        <label class="check"><input type="checkbox" checked={plan.rowVectors} onchange={(e) => { const v = e.currentTarget.checked; edit((s) => { s.rowVectors = v; }); }} /> Transpose the matrices, for shaders that write mul(vector, matrix)</label>
      {/if}
    </section>
  {/if}

  {#if plan.textures.size}
    <section data-name="Textures">
      <h3>Textures</h3>
      {#each plan.item.module.globals.filter((g) => g.kind === 'texture') as g (g.name)}
        {@const t = plan.textures.get(g.name)!}
        <div class="texture" role="group" aria-label={g.label} ondragover={(e) => e.preventDefault()} ondrop={(e) => { e.preventDefault(); const f = e.dataTransfer?.files[0]; if (f) void chooseImage(g.label, f); }}>
          <button class="swatch" title="Choose an image" aria-label="Choose an image for {g.label}" onclick={() => chooseImage(g.label)}>
            {#if t.kind === 'asset'}<img src={assetUrl(t.asset.id)} alt="" />{:else if t.kind === 'builtin' && /marble|brick/.test(t.id)}<img src={`/shaders/tex/${t.id}.webp`} alt="" />{:else if t.kind === 'previous' || t.kind === 'pass'}<span>pass</span>{:else}<span>{t.kind === 'builtin' ? t.id : t.kind === 'environment' ? 'HDRI' : t.kind}</span>{/if}
          </button>
          <div class="what">
            <label for={`tex-${g.name}`}>{g.label}</label>
            <select id={`tex-${g.name}`} value={encode(t)} onchange={(e) => { const v = e.currentTarget.value; e.currentTarget.value = encode(t); chooseTexture(g.label, v); }}>
              {#if t.kind === 'asset'}<option value="asset">{t.asset.name}</option>{/if}
              <option value="pick">Image from a file…</option>
              <option value="auto">Automatic</option>
              <optgroup label="From a pass"><option value="previous">Result of the previous pass</option>
                {#each viewer.passes as p, i (p.key)}{#each { length: Math.max(1, viewer.plans.find((x) => x.item.key === p.key)?.fragment?.outputs.length ?? 1) } as _, n}
                  <option value={`pass:${p.key}:${n}`}>{i + 1}. {viewer.title(p.id)}{n ? `, output ${n + 1}` : ''}{viewer.passes.findIndex((x) => x.key === pass.key) <= i ? ' (previous frame)' : ''}</option>{/each}{/each}</optgroup>
              {#if channels.length || t.kind === 'model'}<optgroup label="From the model">{#each new Set([...channels, ...(t.kind === 'model' ? [t.channel] : [])]) as c}<option value={`model:${c}`}>{c}</option>{/each}</optgroup>{/if}
              <optgroup label="Live">{#if viewer.environment || t.kind === 'environment'}<option value="environment">Environment (HDRI)</option>{/if}<option value="music">Music, frequencies and wave</option><option value="camera">Webcam</option></optgroup>
              <optgroup label="Included">{#each BUILTIN as b}<option value={`builtin:${b.id}`}>{b.label}</option>{/each}</optgroup>
            </select>
            {#if !(g.texture.view === 'cube' && (t.kind === 'pass' || t.kind === 'previous'))}<label class="check"><input type="checkbox" checked={t.flip ?? ((t.kind === 'pass' || t.kind === 'previous') && plan.convention === 'opengl')} onchange={(e) => { const flip = e.currentTarget.checked; edit((s) => { s.textures[g.label] = { ...(($state.snapshot(t)) as TextureSource), flip }; }); }} /> Flip vertically</label>{/if}
          </div>
        </div>
        {#if t.kind === 'camera' && !viewer.cameraOn}<p class="hint">The webcam is off. <button class="link" onclick={() => viewer.openCamera()}>Turn it on</button></p>{/if}
        {#if viewer.imageError(pass, g.label)}<p class="hint bad">{viewer.imageError(pass, g.label)}</p>{/if}
      {/each}
      {#each samplers as g (g.name)}
        {@const s = sampler(g.label)}
        <div class="row"><span title={g.label}>{g.label}</span>
          <select aria-label="{g.label} filter" value={s.filter} onchange={(e) => { const filter = e.currentTarget.value as GPUFilterMode; edit((x) => { x.samplers[g.label] = { ...s, filter }; }); }}><option value="linear">Smooth</option><option value="nearest">Pixelated</option></select>
          <select aria-label="{g.label} edges" value={s.wrap} onchange={(e) => { const wrap = e.currentTarget.value as GPUAddressMode; edit((x) => { x.samplers[g.label] = { ...s, wrap }; }); }}><option value="repeat">Repeat</option><option value="clamp-to-edge">Clamp</option><option value="mirror-repeat">Mirror</option></select>
        </div>
      {/each}
    </section>
  {/if}

  {#if plan.buffers.length}
    <section data-name="Buffers">
      <h3>Buffers</h3>
      {#each plan.buffers as b (b.global.name)}
        <div class="row"><span title={b.global.label}>{b.global.label}</span>
          <select aria-label="Content of {b.global.label}" value={b.from ? `from:${b.from}` : b.fill} onchange={(e) => { const v = e.currentTarget.value; edit((s) => { const old = s.buffers[b.global.label] ?? {}; s.buffers[b.global.label] = v.startsWith('from:') ? { ...old, from: v.slice(5) } : { ...old, from: '', fill: v as BufferFill }; }); }}>
            <option value="zero">Zeros</option><option value="random">Random, 0 to 1</option><option value="mesh">Vertices of the model</option>
            {#each viewer.plans.filter((p) => p.index < plan!.index && p.buffers.some((x) => x.global.label === b.global.label)) as p}<option value={`from:${p.item.key}`}>Shared with {p.item.name}</option>{/each}
          </select>
          {#if !b.fixed}<input type="number" min="1" title="Elements" aria-label="Elements of {b.global.label}" value={b.length} onchange={(e) => { const length = whole(e); edit((s) => { s.buffers[b.global.label] = { ...s.buffers[b.global.label], length }; }); }} />{/if}
        </div>
      {/each}
    </section>
  {/if}

  <section data-name="Drawing">
    <h3>Drawing</h3>
    <div class="row"><label for="convention">Coordinates</label>
      <select id="convention" class="wide" value={plan.convention} onchange={(e) => { const v = e.currentTarget.value as Convention; edit((s) => { s.convention = v; }); }}><option value="direct3d">Direct3D and Metal, y starts at the top</option><option value="opengl">OpenGL, y starts at the bottom</option><option value="vulkan">Vulkan, clip space upside down</option></select></div>
    {#if plan.fragment}
      <div class="row"><label for="output">Draws on</label>
        <select id="output" class="wide" value={settings.output ?? ''} onchange={(e) => optional('output', e.currentTarget.value, e.currentTarget.value as 'new' | 'over' | 'deep')}><option value="">Automatic, now {plan.over ? 'the previous image' : 'a new image'}</option><option value="new">A new image</option><option value="over">The previous image</option><option value="deep">The same scene, with its depth</option></select></div>
      <div class="row"><label for="blend">Blending</label>
        <select id="blend" class="wide" value={settings.blend ?? 'none'} onchange={(e) => { const v = e.currentTarget.value as Blend; edit((s) => { s.blend = v; }); }}><option value="none">None</option><option value="alpha">Transparency</option><option value="add">Add</option><option value="multiply">Multiply</option></select></div>
      <div class="row"><label for="cull">Faces</label>
        <select id="cull" class="wide" value={settings.cull ?? 'none'} onchange={(e) => { const v = e.currentTarget.value as GPUCullMode; edit((s) => { s.cull = v; }); }}><option value="none">Both sides</option><option value="back">Hide the back</option><option value="front">Hide the front</option></select></div>
      <div class="row"><label for="topology">Primitive</label>
        <select id="topology" class="wide" value={settings.topology ?? 'triangle-list'} onchange={(e) => { const v = e.currentTarget.value as GPUPrimitiveTopology; edit((s) => { s.topology = v; }); }}><option value="triangle-list">Triangles</option><option value="triangle-strip">Triangle strip</option><option value="line-list">Lines</option><option value="line-strip">Line strip</option><option value="point-list">Points</option></select></div>
      {#if counts.length}
        <div class="row"><label for="indirect" title="The graphics card reads how many vertices and instances to draw from a buffer">Indirect draw</label>
          <select id="indirect" class="wide" value={plan.indirect ? `${plan.indirect.key}|${plan.indirect.label}` : ''} onchange={(e) => { const [key, ...label] = e.currentTarget.value.split('|'); edit((s) => { if (key) s.indirect = { key, label: label.join('|') }; else delete s.indirect; }); }}>
            <option value="">No</option>{#each counts as c}<option value={`${c.key}|${c.label}`}>{c.label} of {c.name}</option>{/each}</select></div>
      {/if}
      {#if plan.geometry === 'none' && plan.vertex && !plan.indirect}<div class="row"><label for="vertices">Vertices</label><input id="vertices" type="number" min="1" value={settings.vertices ?? (plan.inputs.length ? plan.buffers[0]?.length : plan.vertices)} onchange={(e) => { const v = whole(e); edit((s) => { s.vertices = v; }); }} /></div>{/if}
      {#if !plan.indirect}<div class="row"><label for="instances">Instances</label><input id="instances" type="number" min="1" value={plan.instances} onchange={(e) => { const v = whole(e); edit((s) => { s.instances = v; }); }} /></div>{/if}
      <label class="check"><input type="checkbox" checked={plan.depth} onchange={(e) => { const v = e.currentTarget.checked; edit((s) => { s.depth = v; }); }} /> Depth test</label>
    {/if}
    <div class="row"><label for="scale">Resolution</label>
      <select id="scale" class="wide" value={plan.scale} onchange={(e) => { const v = +e.currentTarget.value; edit((s) => { s.scale = v; }); }}>{#each [[2, 'Double'], [1, 'Same as the preview'], [0.5, 'Half'], [0.25, 'Quarter'], [0.125, 'Eighth'], [0.0625, 'Sixteenth'], [0.03125, 'Thirty-second'], [0, '256 × 128, for a color table']] as [v, l]}<option value={v}>{l}</option>{/each}</select></div>
    {#if plan.compute}
      <div class="row groups"><span>Compute groups</span>
        {#each [0, 1, 2] as i}<input type="number" min="1" placeholder="auto" aria-label="Compute groups {'xyz'[i]}" value={settings.dispatch?.[i] ?? ''} onchange={(e) => { const n = whole(e); edit((s) => { if (n === undefined) delete s.dispatch; else { const d = [...(s.dispatch ?? [1, 1, 1])] as [number, number, number]; d[i] = n; s.dispatch = d; } }); }} />{/each}</div>
    {/if}
    <button class="link" onclick={() => edit((s) => { for (const k of Object.keys(s)) delete (s as Record<string, unknown>)[k]; Object.assign(s, { values: {}, sources: {}, inputs: {}, textures: {}, samplers: {}, buffers: {} }); })}>Reset everything in this pass</button>
  </section>
</div>
{:else if !pass.enabled}<p class="note">This pass is skipped.</p>
{:else if viewer.compiling}<p class="note">Compiling. The first shader of a project also loads its packages.</p>{/if}

<style>
  /* One column for each thing that can be connected; they scroll on their own. */
  .columns { flex: 1; min-height: 0; display: flex; overflow-x: auto; overflow-y: hidden; }
  section { flex: 1 0 290px; min-width: 0; overflow-y: auto; padding: 10px 14px 14px; border-right: 1px solid var(--line); } section:last-child { border-right: 0; }
  .uniform-column { flex: 1.5 0 350px; } .file { width: 100%; margin: 3px 0; }
  @container (min-width: 1180px) { .double { flex-grow: 3; } .double .uniforms { columns: 2; column-gap: 28px; } } .uniforms > :global(*) { break-inside: avoid; }
  h3 { font-size: 13px; font-weight: 600; margin: 0 0 6px; } h4 { font-size: 13px; font-weight: 500; color: var(--muted); margin: 10px 0 2px; }
  .row { display: grid; grid-template-columns: minmax(80px, 36%) minmax(0, 1fr); grid-auto-columns: minmax(56px, 84px); grid-auto-flow: column; gap: 6px; align-items: center; min-height: 30px; }
  .groups { grid-template-columns: minmax(80px, 36%) repeat(3, minmax(0, 1fr)); }
  .row > label, .row > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } small { color: var(--muted); margin-left: 3px; } .row input { width: 100%; }
  .hint, .note { color: var(--muted); margin: 2px 0 0; } .note { padding: 10px 12px; border-bottom: 1px solid var(--line); } .bad { color: var(--error); }
  .check { display: flex; gap: 6px; align-items: center; color: var(--muted); padding: 3px 0; }
  .texture { display: grid; grid-template-columns: 54px minmax(0, 1fr); gap: 10px; padding: 5px 0; } .what { display: grid; gap: 2px; } .what select { width: 100%; }
  .swatch { width: 54px; height: 54px; padding: 0; overflow: hidden; background: var(--soft); color: var(--muted); font-size: .85em; } .swatch img { width: 100%; height: 100%; object-fit: cover; display: block; }
</style>
