<script lang="ts">
  import { onMount } from 'svelte';
  import './viewer.css';
  import { viewer } from './viewer.svelte';
  import { upload } from './api';
  import Icon from './Icon.svelte';
  import Inspector from './Inspector.svelte';
  import Passes from './Passes.svelte';
  import Projects from './Projects.svelte';
  import ShaderList from './ShaderList.svelte';

  /** `wide` leaves only the image: the Hub hides its menu, and this screen its list and settings. */
  let { wide = $bindable(false) }: { wide?: boolean } = $props();

  let canvas = $state<HTMLCanvasElement>();
  let box = $state<HTMLDivElement>();
  let stage = $state<HTMLElement>();
  const stored = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
  const store = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* not kept */ } };
  let settings = $state(stored('viewer.settings') !== 'off');
  let height = $state(+(stored('viewer.height') ?? 0) || 0.34);

  onMount(() => { void viewer.start(); return () => { wide = false; }; });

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

  let last: [number, number] | null = null;
  const at = (e: PointerEvent) => { const r = canvas!.getBoundingClientRect(), k = canvas!.width / r.width; return [(e.clientX - r.left) * k, (e.clientY - r.top) * k]; };
  function down(e: PointerEvent) { canvas!.setPointerCapture(e.pointerId); last = [e.clientX, e.clientY]; const [x, y] = at(e); viewer.mouse = [x, y, x, y]; viewer.redraw(); }
  function move(e: PointerEvent) {
    const [x, y] = at(e); viewer.mouse[0] = x; viewer.mouse[1] = y;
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
    if (!pass || !/\.(glb|gltf|obj)$/i.test(file.name)) { viewer.failure = 'Drop a GLB, glTF or OBJ model here. Images go on a texture, in the settings.'; return; }
    try { viewer.failure = ''; viewer.useModel(pass, await upload(file)); } catch (x) { viewer.failure = (x as Error).message; }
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
  const has3D = $derived(viewer.plans.some((p) => p.geometry !== 'none' && p.geometry !== 'quad'));
  const hex = (c: number[]) => '#' + c.map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') wide = false; }} />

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
      <div class="bar">
        <button class="icon" title={viewer.playing ? 'Pause' : 'Play'} aria-label={viewer.playing ? 'Pause' : 'Play'} onclick={() => (viewer.playing = !viewer.playing)}><Icon name={viewer.playing ? 'pause' : 'play'} /></button>
        <button class="icon" title="Start again from zero" aria-label="Start again" onclick={() => viewer.restart()}><Icon name="restart" /></button>
        <select aria-label="Speed" title="Speed" bind:value={viewer.speed}>{#each [0.1, 0.25, 0.5, 1, 2, 4] as s}<option value={s}>{s}×</option>{/each}</select>
        {#if has3D}
          <button class="icon" class:on={viewer.spin} aria-pressed={viewer.spin} title="Turn the model" aria-label="Turn the model" onclick={() => { viewer.spin = !viewer.spin; viewer.redraw(); viewer.save(); }}><Icon name="spin" /></button>
          <button class="icon" title="Center the camera" aria-label="Center the camera" onclick={() => viewer.resetCamera()}><Icon name="target" /></button>
        {/if}
        <input type="color" title="Background" aria-label="Background" value={hex(viewer.background)} oninput={(e) => { const v = e.currentTarget.value; viewer.background = [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16) / 255) as [number, number, number]; viewer.redraw(); viewer.save(); }} />
        <strong>{viewer.main ? viewer.title(viewer.main) : ''}</strong>
        <span class="grow"></span>
        {#if viewer.passes.length > 1}
          <select class="image" aria-label="Image to show" title="Image to show" value={viewer.show ?? ''} onchange={(e) => { viewer.show = e.currentTarget.value || null; viewer.redraw(); }}>
            <option value="">Final image</option>
            {#each viewer.passes as p, i (p.key)}{#if p.enabled}<option value={p.key}>{i + 1}. {viewer.title(p.id)}</option>{/if}{/each}
          </select>
        {/if}
        {#if !wide}<button class="icon" class:on={settings} aria-pressed={settings} title={settings ? 'Hide the settings' : 'Show the settings'} aria-label="Settings" onclick={() => { settings = !settings; store('viewer.settings', settings ? 'on' : 'off'); }}><Icon name="sliders" /></button>{/if}
        <button class="icon" title={wide ? 'Show everything again (Esc)' : 'Only the image'} aria-label={wide ? 'Show everything again' : 'Only the image'} onclick={() => (wide = !wide)}><Icon name={wide ? 'shrink' : 'expand'} /></button>
      </div>

      {#if viewer.failure}<div class="notice bad" role="alert"><span>{viewer.failure}</span><button class="icon" aria-label="Close" onclick={() => (viewer.failure = '')}><Icon name="close" /></button></div>{/if}
      {#if viewer.project.problem && !viewer.project.loading}
        <div class="notice"><span>{viewer.project.problem} Meanwhile, each shader is compiled with the files of its folder.</span><button disabled={viewer.restoring} onclick={() => viewer.restorePackages()}>{viewer.restoring ? 'Restoring' : 'Restore packages'}</button></div>
      {/if}

      <div class="canvas" bind:this={box} role="presentation" ondragover={(e) => e.preventDefault()} ondrop={dropped}>
        <canvas bind:this={canvas} class:hidden={!viewer.main} use:wheel onpointerdown={down} onpointermove={move} onpointerup={() => (last = null)} onpointercancel={() => (last = null)}
          oncontextmenu={(e) => e.preventDefault()} aria-label="Preview"></canvas>
        {#if viewer.main}<div class="status">{viewer.time.toFixed(1)} s{#if viewer.playing}&nbsp;· {viewer.fps} fps{/if}&nbsp;· {viewer.size[0]} × {viewer.size[1]}{#if viewer.compiling}&nbsp;· compiling{/if}</div>{/if}
        {#if errors.length || viewer.gpuError}
          <div class="errors" role="alert">
            {#if viewer.gpuError}<p>{viewer.gpuError}</p>{/if}
            {#each errors.slice(0, 12) as e}<p><strong>{e.name}</strong>{#if e.path} <span class="where">{e.path.split(/[\\/]/).at(-1)}, line {e.line}</span>{/if}{#if e.id} <code>{e.id}</code>{/if} {e.message}</p>{/each}
            {#if errors.length > 12}<p>and {errors.length - 12} more</p>{/if}
          </div>
        {/if}
      </div>

      {#if settings && !wide && viewer.main}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
        <div class="split" role="separator" aria-orientation="horizontal" aria-label="Height of the settings" aria-valuenow={Math.round(height * 100)} tabindex="0"
          onpointerdown={(e) => e.currentTarget.setPointerCapture(e.pointerId)} onpointermove={resize} onpointerup={() => store('viewer.height', String(height))} onkeydown={resizeKey}></div>
        <div class="settings" bind:this={panel} style:height={`${height * 100}%`}>
          <Passes {jump} />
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
  .errors { position: absolute; inset: 0 0 auto; max-height: 70%; overflow: auto; background: color-mix(in srgb, var(--bg) 92%, transparent); border-bottom: 2px solid var(--error); padding: 10px 14px; user-select: text; -webkit-user-select: text; } .errors p { margin: 0 0 5px; overflow-wrap: anywhere; } .where { color: var(--muted); } code { font: 12px var(--mono); color: var(--error); }
  .split { flex: none; height: 7px; margin: -3px 0; z-index: 1; cursor: row-resize; touch-action: none; } .split:hover { background: color-mix(in srgb, var(--accent) 50%, transparent); }
  .settings { flex: none; min-height: 0; display: flex; flex-direction: column; border-top: 1px solid var(--line); container-type: inline-size; }
</style>
