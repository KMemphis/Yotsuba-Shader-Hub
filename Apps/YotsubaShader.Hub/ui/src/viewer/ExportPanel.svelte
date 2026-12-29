<script lang="ts">
  import { onMount } from 'svelte';
  import { viewer, type Pass } from './viewer.svelte';
  import { chooseFolder, exportShader, getEngines, getFolders, reveal, saveMedia, type Folders } from './api';
  import { cycle, gif, picture, repeats, suggested, video, type Film } from './record';
  import { fromMusic, isColor, sourceOf, valueOf } from './values';

  let { pass }: { pass: Pass } = $props();
  type Kind = 'image' | 'gif' | 'video' | 'shader';
  let kind = $state<Kind>('image'), folders = $state<Folders | null>(null), engines = $state<Record<string, boolean>>({});
  let working = $state<number | null>(null), failed = $state(''), saved = $state<{ path: string; text: string } | null>(null), skipped = $state<string[]>([]), stop: AbortController | null = null;
  onMount(() => { void getFolders().then((f) => (folders = f), () => {}); void getEngines().then((e) => (engines = e), () => {}); });

  // ---- Images and videos ----
  const SIZES: { id: string; label: string; size?: [number, number] }[] = [{ id: 'screen', label: 'As on screen' }, { id: 'hd', label: '1920 × 1080', size: [1920, 1080] }, { id: '4k', label: '3840 × 2160 (4K)', size: [3840, 2160] }, { id: 'square', label: '1080 × 1080, square', size: [1080, 1080] }, { id: 'tall', label: '1080 × 1920, vertical', size: [1080, 1920] }];
  let size = $state('hd'), small = $state(480), clear = $state(false), fps = $state(60), slow = $state(25), length = $state<number | null>(null), loop = $state(true), turn = $state(false);
  const clip = (p: { item: { mesh: Parameters<typeof viewer.playbackOf>[0] | null } }) => { const m = p.item.mesh!, how = viewer.playbackOf(m); return how.paused ? 0 : (m.rig!.clips[how.clip]?.duration ?? 0) / how.speed; };
  const rhythm = $derived(cycle(viewer.plans, clip as never)), own = $derived(suggested(rhythm) / viewer.speed), seconds = $derived(length ?? +Math.min(30, Math.max(0.5, own)).toFixed(2));
  const exact = $derived(repeats(rhythm, seconds * viewer.speed)), has3D = $derived(viewer.plans.some((p) => p.geometry !== 'none' && p.geometry !== 'quad'));
  const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
  function pixels(): [number, number] {
    const [w, h] = SIZES.find((s) => s.id === size)?.size ?? viewer.size;
    if (kind !== 'gif') return [even(w), even(h)];
    const k = small / Math.max(viewer.size[0], viewer.size[1]);
    return [even(viewer.size[0] * k), even(viewer.size[1] * k)];
  }
  async function run() {
    failed = ''; saved = null; working = 0; stop = new AbortController();
    viewer.busy = true;
    try {
      const scene = await viewer.scene(), [width, height] = pixels(), title = viewer.title(viewer.main);
      const film: Film = { width, height, fps: kind === 'gif' ? slow : fps, seconds, speed: viewer.speed, turn: turn && has3D, loop: loop && !viewer.usesMusic, signal: stop.signal, progress: (v) => (working = v) };
      const data = kind === 'image' ? await picture(scene, width, height, clear) : await (kind === 'gif' ? gif : video)(scene, exact, film);
      const r = await saveMedia(`${title}.${kind === 'image' ? 'png' : kind === 'gif' ? 'gif' : 'mp4'}`, data);
      saved = { path: r.path, text: `${r.name}, ${width} × ${height}, ${data.size > 1e6 ? `${(data.size / 1e6).toFixed(1)} MB` : `${Math.ceil(data.size / 1000)} KB`}` };
    } catch (e) { if ((e as Error).name !== 'AbortError') failed = (e as Error).message; }
    finally { viewer.busy = false; viewer.redraw(); working = null; stop = null; }
  }

  // ---- The shader for an engine ----
  const ENGINES = [
    { id: 'godot:0', label: 'Godot, 3D material', plugin: 'godot' }, { id: 'godot:1', label: 'Godot, 2D material', plugin: 'godot' }, { id: 'unity:0', label: 'Unity (built-in pipeline)' },
    { id: 'monogame:0', label: 'MonoGame, every platform (.zip)', plugin: 'monogame' },
    { id: 'kni:0', label: 'KNI', plugin: 'kni' }, { id: 'fna:0', label: 'FNA', plugin: 'fna' }, { id: 'source:0', label: 'Source: HLSL, GLSL, Metal, WGSL and SPIR-V' },
  ];
  let engine = $state('godot:0');
  const chosen = $derived(ENGINES.find((e) => e.id === engine)!), missing = $derived(!!chosen.plugin && engines[chosen.plugin] === false);
  const plan = $derived(viewer.plans.find((p) => p.item.key === pass.key));
  async function write() {
    if (!plan) return;
    failed = ''; saved = null; working = 0;
    try {
      const s = plan.item.settings, { globals } = plan.item.module, [name, option] = engine.split(':');
      const uniforms = globals.flatMap((g) => (g.kind !== 'uniform' ? [] : plan.leaves.get(g.name)!.map((l) => {
        const hint = plan.item.hints[l.name], source = sourceOf(l, hint, s), t = l.type;
        return { global: g.label, path: g.type.kind === 'struct' ? l.path : '', type: t.kind === 'mat' ? `mat${t.cols}x${t.rows}` : `${t.comp === 'f32' ? 'float' : t.comp === 'i32' ? 'int' : 'uint'}${t.kind === 'vec' ? t.n : ''}`,
          value: source === 'manual' ? valueOf(l, hint, s, viewer.time) : null, auto: source === 'manual' ? null : source, min: hint?.min ?? null, max: hint?.max ?? null, color: isColor(l, hint) };
      })));
      const wrap = plan.geometry === 'none' || plan.geometry === 'quad' ? 'clamp-to-edge' : 'repeat', samplers = globals.filter((g) => g.kind === 'sampler');
      const how = (label: string) => s.samplers[label] ?? { filter: 'linear', wrap };
      const textures = [...globals.filter((g) => g.kind === 'texture').map((g) => {
        const source = plan.textures.get(g.name)!, near = samplers.find((x) => x.label.includes(g.label)) ?? samplers[0];
        return { name: g.label, asset: source.kind === 'asset' ? source.asset.id : null, ...how(near?.label ?? '') };
      }), ...samplers.map((g) => ({ name: g.label, asset: null, sampler: true, ...how(g.label) }))];
      const r = await exportShader({ id: pass.id, engine: name, option: +option, uniforms, textures, inputs: plan.inputs.map((i) => ({ label: i.label, source: i.source })), rowVectors: plan.rowVectors, blend: s.blend ?? 'none', cull: s.cull ?? 'none', depth: plan.depth });
      saved = { path: r.path, text: r.files.join(', ') }; skipped = r.skipped;
    } catch (e) { failed = (e as Error).message; }
    working = null;
  }
  const loose = $derived(plan ? [...plan.leaves.values()].flat().some((l) => plan.item.settings.timeline?.tracks[l.path] || fromMusic(sourceOf(l, plan.item.hints[l.name], plan.item.settings))) : false);

  async function folder() { const f = await chooseFolder(kind === 'shader' ? 'shaders' : 'media').catch((e) => { failed = e.message; return null; }); if (f && folders) folders = { ...folders, [kind === 'shader' ? 'shaders' : 'media']: f }; }
  const short = (p: string) => p.split(/[\\/]/).slice(-2).join('/');
</script>

<div class="kinds" role="tablist">{#each [['image', 'Image'], ['gif', 'GIF'], ['video', 'Video'], ['shader', 'For an engine']] as const as [id, label]}<button role="tab" aria-selected={kind === id} class:on={kind === id} disabled={working !== null} onclick={() => { kind = id; failed = ''; saved = null; }}>{label}</button>{/each}</div>

{#if kind === 'shader'}
  <label>Engine <select bind:value={engine}>{#each ENGINES as e}<option value={e.id}>{e.label}</option>{/each}</select></label>
  <p>{viewer.title(pass.id)}, with its values now. The time, the camera and the vertex data use what the engine gives.{#if viewer.passes.length > 1} Only the selected pass is exported.{/if}</p>
  {#if loose}<p>The timeline and the music do not go with it: each value stays as it is at this moment.</p>{/if}
  {#if engine.startsWith('monogame')}<p>The zip has one folder for each platform: DesktopGL, WindowsDX, DirectX12, DesktopVK, iOS and Android.</p>{/if}
  {#if missing}<p class="bad">The {chosen.plugin} plugin is not installed. Install it from the Plugins page of the Hub.</p>{/if}
{:else}
  {#if kind === 'gif'}<label>Longest side <select bind:value={small}>{#each [320, 480, 640, 800] as v}<option value={v}>{v} pixels</option>{/each}</select></label>
  {:else}<label>Size <select bind:value={size}>{#each SIZES as s}<option value={s.id}>{s.label}</option>{/each}</select></label>{/if}
  {#if kind === 'image'}
    <label class="check"><input type="checkbox" bind:checked={clear} /> Transparent background</label>
  {:else}
    <label>Seconds <input type="number" min="0.5" max="60" step="0.5" value={seconds} onchange={(e) => { const v = e.currentTarget.valueAsNumber; length = v > 0 ? Math.min(60, Math.max(0.2, v)) : null; }} /></label>
    {#if kind === 'gif'}<label>Frames per second <select bind:value={slow}>{#each [10, 20, 25] as v}<option value={v}>{v}</option>{/each}</select></label>
    {:else}<label>Frames per second <select bind:value={fps}>{#each [30, 60] as v}<option value={v}>{v}</option>{/each}</select></label>{/if}
    {#if has3D}<label class="check"><input type="checkbox" bind:checked={turn} /> The model gives one whole turn</label>{/if}
    {#if viewer.usesMusic}<p>It starts where the song is now{kind === 'video' ? ', and takes its sound' : ''}.</p>
    {:else}
      <label class="check"><input type="checkbox" bind:checked={loop} /> Perfect loop</label>
      {#if loop}<p>{exact ? 'The shader repeats by itself in this time, so the end meets the start exactly.' : 'This shader does not repeat in this time, so the end blends into the start.'}</p>{/if}
    {/if}
  {/if}
{/if}

{#if working !== null}
  {#if kind === 'gif' || kind === 'video'}<progress max="1" value={working} aria-label="Progress"></progress><button onclick={() => stop?.abort()}>Cancel</button>{:else}<p>Working</p>{/if}
{:else}
  <button class="primary" disabled={kind === 'shader' && (missing || !plan)} onclick={() => (kind === 'shader' ? write() : run())}>{kind === 'image' ? 'Save image' : kind === 'gif' ? 'Save GIF' : kind === 'video' ? 'Save video' : 'Export'}</button>
{/if}
{#if saved}<p class="saved" role="status">Saved {saved.text}. <button class="link" onclick={() => void reveal(saved!.path)}>Show in folder</button></p>{/if}
{#if saved && kind === 'shader' && skipped.length}<p class="bad" role="alert">Not in the zip:
{skipped.join('\n')}</p>{/if}
{#if failed}<p class="bad" role="alert">{failed}</p>{/if}
{#if folders}<p class="folder" title={kind === 'shader' ? folders.shaders : folders.media}>In {short(kind === 'shader' ? folders.shaders : folders.media)}{#if folders.choose}&nbsp;· <button class="link" onclick={folder}>Change</button>{/if}</p>{/if}

<style>
  .kinds { display: flex; gap: 4px; } .kinds button { flex: 1; padding: 4px 6px; white-space: nowrap; } .kinds .on { background: color-mix(in srgb, var(--accent) 18%, transparent); border-color: var(--accent); }
  label { display: grid; grid-template-columns: 1fr 1.4fr; align-items: center; gap: 8px; } label select, label input { width: 100%; } .check { display: flex; gap: 6px; } .check input { width: auto; }
  p { margin: 0; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; } .saved { color: var(--text); } .bad { color: var(--error); white-space: pre-line; max-height: 160px; overflow: auto; user-select: text; -webkit-user-select: text; } progress { width: 100%; accent-color: var(--accent); }
</style>
