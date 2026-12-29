<script lang="ts">
  import { onMount } from 'svelte';
  import './viewer.css';
  import { viewer } from './viewer.svelte';
  import { getEditors, openInEditor, upload } from './api';
  import type { ModelView } from './overlay';
  import Animation from './Animation.svelte';
  import Exhibit from './Exhibit.svelte';
  import ExportPanel from './ExportPanel.svelte';
  import Icon from './Icon.svelte';
  import Inspector from './Inspector.svelte';
  import LensBox from './LensBox.svelte';
  import Menu from './Menu.svelte';
  import Passes from './Passes.svelte';
  import Projects from './Projects.svelte';
  import ShaderList from './ShaderList.svelte';
  import SongBar from './SongBar.svelte';
  import Surroundings from './Surroundings.svelte';
  import Timeline from './Timeline.svelte';
  import Variants from './Variants.svelte';

  /** `wide` leaves only the image: the Hub hides its menu, and this screen its list and settings. */
  let { wide = $bindable(false) }: { wide?: boolean } = $props();

  let canvas = $state<HTMLCanvasElement>();
  let box = $state<HTMLDivElement>();
  let stage = $state<HTMLElement>();
  const stored = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
  const store = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* not kept */ } };
  let settings = $state(stored('viewer.settings') !== 'off');
  let height = $state(+(stored('viewer.height') ?? 0) || 0.34);

  /** Every shader of the project, one after another, over the whole screen. */
  let exhibit = $state(false);
  let editors = $state<{ id: string; name: string }[]>([]), editor = $state<string>();
  onMount(() => {
    void viewer.start();
    void getEditors().then((e) => { editors = e.editors; editor = e.chosen; }, () => {});
    return () => { wide = false; };
  });
  function present(on: boolean) { exhibit = on; wide = on; }
  async function openCode(path: string, line: number) { try { viewer.failure = ''; await openInEditor(path, line, editor); } catch (e) { viewer.failure = (e as Error).message; } }
  const where = $derived(editors.find((e) => e.id === editor)?.name ?? 'your editor');
  const chosen = $derived(viewer.passes.find((p) => p.key === viewer.selected) ?? viewer.passes[0]);
  const code = $derived(chosen && viewer.info(chosen.id));

  $effect(() => {
    if (!canvas || !box) return;
    const c = canvas, b = box;
    const fit = () => {
      const k = Math.min(devicePixelRatio || 1, 2), w = Math.max(1, Math.round(b.clientWidth * k)), h = Math.max(1, Math.round(b.clientHeight * k));
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; viewer.redraw(); }
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(b);
    let stop = () => {}, gone = false;
    void viewer.attach(c).then((s) => { if (gone) s(); else stop = s; });
    return () => { gone = true; observer.disconnect(); stop(); };
  });

  let last: [number, number] | null = null, lensAt = $state<[number, number]>([0, 0]);
  function slide(e: PointerEvent) { if (e.type === 'pointerdown') (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); else if (!e.buttons) return; const r = box!.getBoundingClientRect(); viewer.line = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); viewer.redraw(); }
  const at = (e: PointerEvent) => { const r = canvas!.getBoundingClientRect(), k = canvas!.width / r.width; return [(e.clientX - r.left) * k, (e.clientY - r.top) * k]; };
  function down(e: PointerEvent) { canvas!.setPointerCapture(e.pointerId); last = [e.clientX, e.clientY]; const [x, y] = at(e); viewer.mouse = [x, y, x, y]; viewer.redraw(); }
  function move(e: PointerEvent) {
    const [x, y] = at(e); viewer.mouse[0] = x; viewer.mouse[1] = y;
    if (viewer.lens) { const r = canvas!.getBoundingClientRect(); lensAt = [e.clientX - r.left, e.clientY - r.top]; viewer.point([x, y]); }
    if (!last) return;
    viewer.drag(e.clientX - last[0], e.clientY - last[1], e.button === 2 || (e.buttons & 6) > 0 || e.shiftKey);
    last = [e.clientX, e.clientY];
  }
  function wheel(node: HTMLElement) {
    const on = (e: WheelEvent) => { e.preventDefault(); viewer.zoom(e.deltaY); };
    node.addEventListener('wheel', on, { passive: false });
    return { destroy: () => node.removeEventListener('wheel', on) };
  }
  // The line between the image and the settings can be dragged.
  const limit = (v: number) => Math.max(0.15, Math.min(0.75, v));
  function resize(e: PointerEvent) { if (e.buttons) { const r = stage!.getBoundingClientRect(); height = limit((r.bottom - e.clientY) / r.height); } }
  function resizeKey(e: KeyboardEvent) { const d = e.key === 'ArrowUp' ? 0.03 : e.key === 'ArrowDown' ? -0.03 : 0; if (d) { e.preventDefault(); height = limit(height + d); store('viewer.height', String(height)); } }

  /** A model dropped on the image goes to the selected pass. */
  async function dropped(e: DragEvent) {
    const file = e.dataTransfer?.files[0], pass = viewer.passes.find((p) => p.key === viewer.selected);
    if (!file) return;
    e.preventDefault();
    try {
      viewer.failure = '';
      if (/\.hdr$/i.test(file.name)) { viewer.setEnvironment({ asset: await upload(file) }); return; }
      if (/\.(mp3|m4a|aac|wav|flac|ogg)$/i.test(file.name)) { viewer.useSong(await upload(file)); if (!viewer.usesMusic) viewer.failure = 'The song is ready. Choose Music in a texture, or as the source of a uniform.'; return; }
      if (!pass || !/\.(glb|gltf|obj)$/i.test(file.name)) { viewer.failure = 'Drop a GLB, glTF or OBJ model, an HDRI environment (.hdr) or a song here. Images go on a texture, in the settings.'; return; }
      viewer.useModel(pass, await upload(file));
    } catch (x) { viewer.failure = (x as Error).message; }
  }

  /** The settings are columns side by side; when they do not all fit, these bring one into view. */
  let panel = $state<HTMLElement>();
  const jump = (name: string) => panel?.querySelector(`section[data-name="${name}"]`)?.scrollIntoView({ behavior: 'smooth', inline: 'start', block: 'nearest' });

  const errors = $derived(viewer.passes.filter((p) => p.enabled).flatMap((p) => {
    const c = viewer.compiled[p.id], name = viewer.title(p.id);
    return [
      ...(c && !c.result.ok ? c.result.problems.map((x) => ({ ...x, name })) : []),
      ...viewer.problems.filter((x) => x.key === p.key).map((x) => ({ message: x.message, name, id: undefined, path: undefined, line: 0 })),
    ];
  }));
  const cubes = $derived(viewer.plans.some((p) => p.item.module.globals.some((g) => g.kind === 'texture' && g.texture.view === 'cube')));
  const has3D = $derived(viewer.plans.some((p) => p.geometry !== 'none' && p.geometry !== 'quad'));
  /** The animated model of the selected pass or, if it has none, of the first pass that has one. */
  const animated = $derived([...viewer.plans].sort((a, b) => +(b.item.key === viewer.selected) - +(a.item.key === viewer.selected)).find((p) => p.item.mesh?.rig)?.item.mesh);
  const line = $derived(chosen && viewer.settingsOf(chosen).timeline);
  const seen = $derived(viewer.plans.find((p) => p.item.key === viewer.selected) ?? viewer.plans[0]);
  const VIEWS: { id: ModelView; label: string; title: string }[] = [{ id: 'shader', label: 'Shader', title: 'What the shader draws' }, { id: 'wire', label: 'Mesh', title: 'The triangles, where the vertex shader puts them' }, { id: 'normals', label: 'Normals', title: 'Where each face looks: red is x, green is y and blue is z' }, { id: 'uv', label: 'UV', title: 'Texture coordinates: red is u and green is v' }, { id: 'bones', label: 'Bones', title: 'The skeleton of the model' }];
  const views = $derived(seen?.item.mesh && seen.geometry !== 'none' && seen.geometry !== 'quad' ? VIEWS.filter((v) => v.id !== 'bones' || !!seen.item.mesh?.rig) : []);
  $effect(() => { if (viewer.modelView !== 'shader' && !views.some((v) => v.id === viewer.modelView)) viewer.modelView = 'shader'; });
  const sides = $derived.by(() => {
    const c = viewer.compare;
    if (!c) return null;
    const own = chosen && viewer.variantOf(chosen), name = viewer.title(viewer.main);
    return [own && c.kind !== 'shader' ? own.variant.name + (own.changed ? ', edited' : '') : c.kind === 'shader' ? name : 'Now', c.kind === 'shader' ? viewer.title(c.shader) : c.kind === 'code' ? 'Values in the code' : viewer.variants[c.shader]?.find((v) => v.id === c.variant)?.name ?? ''];
  });
  const hex = (c: number[]) => '#' + c.map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') { if (exhibit) present(false); else wide = false; } }} onpointerdown={() => viewer.wake()} />

<div class="viewer" class:wide>
  {#if !viewer.project}
    <div class="start">
      {#if viewer.ready}
        <h1>Shader Viewer</h1>
        <p>Open a .csproj to see its C# shaders running. They change here as soon as you save them in your editor.</p>
        <button class="primary" disabled={viewer.opening} onclick={() => viewer.pickProject()}>Open project</button>
        {#if viewer.failure}<p class="bad" role="alert">{viewer.failure}</p>{/if}
        {#if viewer.recent.length}<div class="recent"><h2>Your projects</h2><Projects /></div>{/if}
      {/if}
    </div>
  {:else}
    <section class="stage" bind:this={stage}>
      {#if !exhibit}<div class="bar">
        <button class="icon" title={viewer.playing ? 'Pause' : 'Play'} aria-label={viewer.playing ? 'Pause' : 'Play'} onclick={() => (viewer.playing = !viewer.playing)}><Icon name={viewer.playing ? 'pause' : 'play'} /></button>
        <button class="icon" title="Start again from zero" aria-label="Start again" onclick={() => viewer.restart()}><Icon name="restart" /></button>
        <select aria-label="Speed" title="Speed" bind:value={viewer.speed}>{#each [0.1, 0.25, 0.5, 1, 2, 4] as s}<option value={s}>{s}×</option>{/each}</select>
        {#if has3D}
          <button class="icon" class:on={viewer.spin} aria-pressed={viewer.spin} title="Turn the model" aria-label="Turn the model" onclick={() => { viewer.spin = !viewer.spin; viewer.redraw(); viewer.save(); }}><Icon name="spin" /></button>
          <button class="icon" title="Center the camera" aria-label="Center the camera" onclick={() => viewer.resetCamera()}><Icon name="target" /></button>
        {/if}
        <input type="color" title="Background" aria-label="Background" value={hex(viewer.background)} oninput={(e) => { const v = e.currentTarget.value; viewer.background = [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16) / 255) as [number, number, number]; viewer.redraw(); viewer.save(); }} />
        {#if has3D || viewer.environment || cubes}<Menu icon="sun" title="HDRI environment" on={!!viewer.environment}><Surroundings /></Menu>{/if}
        <strong>{viewer.main ? viewer.title(viewer.main) : ''}</strong>
        <span class="grow"></span>
        {#if viewer.passes.length > 1}
          <select class="image" aria-label="Image to show" title="Image to show" value={viewer.show ?? ''} onchange={(e) => { viewer.show = e.currentTarget.value || null; viewer.redraw(); }}>
            <option value="">Final image</option>
            {#each viewer.passes as p, i (p.key)}{#if p.enabled}<option value={p.key}>{i + 1}. {viewer.title(p.id)}</option>{/if}{/each}
          </select>
        {/if}
        <button class="icon" class:on={viewer.lens} aria-pressed={viewer.lens} title="Magnifier: the exact value of each pixel" aria-label="Magnifier" onclick={() => { viewer.lens = !viewer.lens; viewer.point(null); }}><Icon name="search" /></button>
        {#if code}<span class="code"><button class="icon" title="Open the code in {where}" aria-label="Open the code in {where}" onclick={() => openCode(code.path, code.line)}><Icon name="code" /></button>
          {#if editors.length > 1}<select aria-label="Editor" title="Editor" bind:value={editor}>{#each editors as e}<option value={e.id}>{e.name}</option>{/each}</select>{/if}</span>{/if}
        {#if chosen}<Menu icon="save" title="Export" width={330}><ExportPanel pass={chosen} /></Menu>{/if}
        <button class="icon" title="Show every shader, one after another, on the whole screen" aria-label="Show every shader on the whole screen" onclick={() => present(true)}><Icon name="show" /></button>
        {#if !wide}<button class="icon" class:on={settings} aria-pressed={settings} title={settings ? 'Hide the settings' : 'Show the settings'} aria-label="Settings" onclick={() => { settings = !settings; store('viewer.settings', settings ? 'on' : 'off'); }}><Icon name="sliders" /></button>{/if}
        <button class="icon" title={wide ? 'Show everything again (Esc)' : 'Only the image'} aria-label={wide ? 'Show everything again' : 'Only the image'} onclick={() => (wide = !wide)}><Icon name={wide ? 'shrink' : 'expand'} /></button>
      </div>{/if}

      {#if viewer.failure}<div class="notice bad" role="alert"><span>{viewer.failure}</span><button class="icon" aria-label="Close" onclick={() => (viewer.failure = '')}><Icon name="close" /></button></div>{/if}
      {#if viewer.project.problem && !viewer.project.loading}
        <div class="notice"><span>{viewer.project.problem} Meanwhile, each shader is compiled with the files of its folder.</span><button disabled={viewer.restoring} onclick={() => viewer.restorePackages()}>{viewer.restoring ? 'Restoring' : 'Restore packages'}</button></div>
      {/if}

      <div class="canvas" bind:this={box} role="presentation" ondragover={(e) => e.preventDefault()} ondrop={dropped}>
        <canvas bind:this={canvas} class:hidden={!viewer.main} use:wheel onpointerdown={down} onpointermove={move} onpointerup={() => (last = null)} onpointercancel={() => (last = null)} onpointerleave={() => viewer.point(null)} class:lensing={viewer.lens}
          oncontextmenu={(e) => e.preventDefault()} aria-label="Preview"></canvas>
        {#if sides && !exhibit}
          <div class="divider" role="slider" tabindex="0" aria-label="Line between the two images" aria-valuenow={Math.round(viewer.line * 100)} aria-valuemin="0" aria-valuemax="100" style:left={`${viewer.line * 100}%`} onpointerdown={slide} onpointermove={slide}
            onkeydown={(e) => { const d = e.key === 'ArrowRight' ? 0.02 : e.key === 'ArrowLeft' ? -0.02 : 0; if (d) { e.preventDefault(); viewer.line = Math.max(0, Math.min(1, viewer.line + d)); viewer.redraw(); } }}><i><Icon name="split" /></i></div>
          <span class="side" style:right={`calc(${(1 - viewer.line) * 100}% + 12px)`}>{sides[0]}</span><span class="side" style:left={`calc(${viewer.line * 100}% + 12px)`}>{sides[1]}</span>
        {/if}
        {#if views.length && !exhibit}<div class="views" role="group" aria-label="What to see of the model">{#each views as v}<button class:on={viewer.modelView === v.id} aria-pressed={viewer.modelView === v.id} title={v.title} onclick={() => { viewer.modelView = v.id; viewer.redraw(); }}>{v.label}</button>{/each}</div>{/if}
        {#if viewer.lens && viewer.lensPixels}<LensBox lens={viewer.lensPixels} x={lensAt[0]} y={lensAt[1]} />{/if}
        {#if exhibit}<Exhibit close={() => present(false)} />{/if}
        {#if viewer.main && !exhibit}<div class="status">{viewer.time.toFixed(1)} s{#if viewer.playing}&nbsp;· {viewer.fps} fps{/if}&nbsp;· {viewer.size[0]} × {viewer.size[1]}{#if viewer.compiling}&nbsp;· compiling{/if}</div>{/if}
        {#if errors.length || viewer.gpuError}
          <div class="errors" role="alert">
            {#if viewer.gpuError}<p>{viewer.gpuError}</p>{/if}
            {#each errors.slice(0, 12) as e}<p><strong>{e.name}</strong>{#if e.path} <button class="link" title="Open it in {where}" onclick={() => openCode(e.path!, e.line)}>{e.path.split(/[\\/]/).at(-1)}, line {e.line}</button>{/if}{#if e.id} <code>{e.id}</code>{/if} {e.message}</p>{/each}
            {#if errors.length > 12}<p>and {errors.length - 12} more</p>{/if}
          </div>
        {/if}
      </div>

      {#if !exhibit}
        {#if viewer.usesMusic}<SongBar />{/if}
        {#if animated}<Animation mesh={animated} />{/if}
        {#if line && chosen}<Timeline pass={chosen} {line} />{/if}
      {/if}

      {#if settings && !wide && viewer.main}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
        <div class="split" role="separator" aria-orientation="horizontal" aria-label="Height of the settings" aria-valuenow={Math.round(height * 100)} tabindex="0"
          onpointerdown={(e) => e.currentTarget.setPointerCapture(e.pointerId)} onpointermove={resize} onpointerup={() => store('viewer.height', String(height))} onkeydown={resizeKey}></div>
        <div class="settings" bind:this={panel} style:height={`${height * 100}%`}>
          <Passes {jump} />
          {#if chosen}<Variants pass={chosen} />{/if}
          {#each viewer.passes as p (p.key)}{#if p.key === viewer.selected}<Inspector pass={p} />{/if}{/each}
        </div>
      {/if}
    </section>
    {#if !wide}<ShaderList />{/if}
  {/if}
</div>

<style>
  .viewer { height: 100%; display: grid; grid-template-columns: minmax(0, 1fr) clamp(236px, 22vw, 320px); grid-template-rows: minmax(0, 1fr); } .viewer.wide { grid-template-columns: minmax(0, 1fr); }
  .start { grid-column: 1 / -1; display: grid; align-content: center; justify-items: center; gap: 14px; padding: 48px; overflow: auto; text-align: center; font-size: 15px; } h1 { font-size: 40px; letter-spacing: -.02em; margin: 0; } .start p { margin: 0; max-width: 52ch; color: var(--muted); } .start .primary { padding: 9px 22px; border-radius: 99px; }
  .recent { width: min(560px, 100%); margin-top: 26px; text-align: left; } h2 { font-size: 14px; margin: 0 10px 6px; }
  .stage { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .bar { display: flex; align-items: center; gap: 4px; padding: 6px 10px; border-bottom: 1px solid var(--line); background: var(--panel); } .bar strong { margin-left: 8px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .grow { flex: 1; } .image { max-width: 220px; }
  .notice { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 7px 12px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; white-space: pre-line; } .notice button { flex: none; } .start .bad, .bad { color: var(--error); }
  .canvas { flex: 1; min-height: 0; position: relative; overflow: hidden; } canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; cursor: grab; } canvas:active { cursor: grabbing; } .hidden { visibility: hidden; }
  .status { position: absolute; left: 10px; bottom: 8px; font-size: 12px; color: #fff; background: rgba(0, 0, 0, .55); padding: 2px 8px; border-radius: 6px; pointer-events: none; font-variant-numeric: tabular-nums; }
  .errors { position: absolute; inset: 0 0 auto; max-height: 70%; overflow: auto; background: color-mix(in srgb, var(--bg) 92%, transparent); border-bottom: 2px solid var(--error); padding: 10px 14px; user-select: text; -webkit-user-select: text; } .errors p { margin: 0 0 5px; overflow-wrap: anywhere; } code { font: 12px var(--mono); color: var(--error); }
  .bar { flex-wrap: wrap; } .code { position: relative; display: inline-flex; } .code select { width: 18px; padding: 0; border-color: transparent; background-color: transparent; color: transparent; }
  .lensing { cursor: crosshair; } .divider { position: absolute; top: 0; bottom: 0; width: 24px; margin-left: -12px; cursor: ew-resize; touch-action: none; z-index: 2; } .divider::before { content: ''; position: absolute; inset: 0 auto 0 11px; width: 2px; background: #fff; box-shadow: 0 0 4px rgba(0, 0, 0, .7); }
  .divider i { position: absolute; top: 50%; left: 50%; width: 30px; height: 30px; margin: -15px; display: grid; place-items: center; border-radius: 99px; background: #fff; color: #000; box-shadow: 0 1px 6px rgba(0, 0, 0, .5); }
  .side { position: absolute; bottom: 40px; z-index: 1; padding: 2px 9px; border-radius: 6px; background: rgba(0, 0, 0, .55); color: #fff; font-size: 12px; pointer-events: none; white-space: nowrap; }
  .views { position: absolute; top: 10px; left: 10px; z-index: 1; display: flex; padding: 2px; border-radius: 9px; background: rgba(0, 0, 0, .5); } .views button { border: 0; background: none; color: #fff; padding: 3px 10px; font-size: 12px; border-radius: 7px; } .views button:hover { background: rgba(255, 255, 255, .15); } .views .on, .views .on:hover { background: #fff; color: #000; }
  .split { flex: none; height: 7px; margin: -3px 0; z-index: 1; cursor: row-resize; touch-action: none; } .split:hover { background: color-mix(in srgb, var(--accent) 50%, transparent); }
  .settings { flex: none; min-height: 0; display: flex; flex-direction: column; border-top: 1px solid var(--line); container-type: inline-size; }
</style>
