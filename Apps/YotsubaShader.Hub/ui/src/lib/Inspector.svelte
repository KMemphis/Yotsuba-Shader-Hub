<script lang="ts">
  import Control from './Control.svelte';
  import { AUTO, IMAGES, autoName, defaultValue, defaultImage, imageUrl, type Hint, type Leaf, type Settings, type SamplerSettings } from './uniforms';
  import type { Declared } from './webgpu';

  type Clock = { time: number; speed: number; paused: boolean };
  let { declared, hints, settings, clock, current, onchange, onbind, ontransport }: {
    declared: Declared; hints: Record<string, Hint>; settings: Settings; clock: Clock; current: Record<string, number[]>;
    onchange: () => void; onbind: () => void; ontransport: (change: Partial<Clock>) => void;
  } = $props();

  const autos = $derived(declared.leaves.filter((l) => autoName(l)));
  const values = $derived(declared.leaves.filter((l) => !autoName(l)));
  const hasTime = $derived(autos.some((l) => autoName(l) === 'time'));
  const speeds = [0, 0.25, 0.5, 1, 2, 4];
  let problem = $state<string | null>(null);

  const manual = (leaf: Leaf) => settings.manual.includes(leaf.path);
  const valueOf = (leaf: Leaf) => settings.values[leaf.path] ?? defaultValue(leaf);
  function set(leaf: Leaf, v: number[]) { settings.values[leaf.path] = v; onchange(); }
  function setManual(leaf: Leaf, on: boolean) {
    if (on) {
      // Starts from what it was showing, so nothing jumps.
      const size = defaultValue(leaf).length;
      settings.values[leaf.path] = Array.from({ length: size }, (_, i) => current[leaf.path]?.[i] ?? 0);
      settings.manual.push(leaf.path);
    } else settings.manual = settings.manual.filter((p) => p !== leaf.path);
    onchange();
  }
  const show = (v: number[] | undefined, leaf: Leaf) =>
    (v ?? []).slice(0, defaultValue(leaf).length).map((n) => (Number.isInteger(n) ? n : n.toFixed(2))).join(', ');

  const imageOf = (name: string) => settings.images[name] ?? { id: defaultImage(name), url: imageUrl(defaultImage(name)) };
  function pickImage(name: string, id: string) {
    if (id === 'file') return;
    problem = null;
    settings.images[name] = { id, url: imageUrl(id) };
    onbind();
  }
  function pickFile(name: string, e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) { problem = `${file.name} is not an image.`; return; }
    const reader = new FileReader();
    reader.onload = () => { problem = null; settings.images[name] = { id: 'file', url: reader.result as string, label: file.name }; onbind(); };
    reader.onerror = () => (problem = `${file.name} could not be read.`);
    reader.readAsDataURL(file);
  }
  const samplerOf = (name: string): SamplerSettings => settings.samplers[name] ?? { filter: 'linear', wrap: 'repeat' };
  function setSampler(name: string, change: Partial<SamplerSettings>) { settings.samplers[name] = { ...samplerOf(name), ...change }; onbind(); }
</script>

<div class="inspector">
  {#if hasTime}
    <section>
      <h3>Time</h3>
      <div class="transport">
        <button onclick={() => ontransport({ paused: !clock.paused })}>{clock.paused ? 'Play' : 'Pause'}</button>
        <button onclick={() => ontransport({ time: 0 })}>Restart</button>
        <label>Speed
          <select value={String(clock.speed)} onchange={(e) => ontransport({ speed: Number(e.currentTarget.value) })}>
            {#each speeds as s}<option value={String(s)}>{s}×</option>{/each}
          </select>
        </label>
      </div>
      <div class="scrub">
        <input aria-label="Time in seconds" type="range" min="0" max={Math.max(60, Math.ceil(clock.time / 60) * 60)} step="0.01" value={clock.time}
          oninput={(e) => ontransport({ time: Number(e.currentTarget.value), paused: true })} />
        <code>{clock.time.toFixed(2)} s</code>
      </div>
    </section>
  {/if}

  {#if autos.length}
    <section>
      <h3>Filled by the preview</h3>
      {#each autos as leaf (leaf.path)}
        {@const name = autoName(leaf)!}
        <div class="auto">
          <span class="name">{leaf.path}<small>{AUTO[name]}</small></span>
          <code>{show(current[leaf.path], leaf)}</code>
          <label title="Turn off to set the value yourself"><input type="checkbox" checked={!manual(leaf)} onchange={(e) => setManual(leaf, !e.currentTarget.checked)} /> Auto</label>
        </div>
        {#if manual(leaf)}<Control {leaf} value={valueOf(leaf)} hint={hints[leaf.name]} onchange={(v) => set(leaf, v)} />{/if}
      {/each}
    </section>
  {/if}

  {#if values.length}
    <section>
      <h3>Values</h3>
      {#each values as leaf (leaf.path + JSON.stringify([leaf.type, hints[leaf.name]]))}
        <Control {leaf} value={valueOf(leaf)} hint={hints[leaf.name]} onchange={(v) => set(leaf, v)} />
      {/each}
    </section>
  {/if}

  {#if declared.textures.length}
    <section>
      <h3>Textures</h3>
      {#each declared.textures as name (name)}
        {@const image = imageOf(name)}
        <div class="texture">
          <img src={image.url} alt="" />
          <span class="name">{name}</span>
          <select aria-label="Image for {name}" value={image.id} onchange={(e) => pickImage(name, e.currentTarget.value)}>
            {#each IMAGES as i}<option value={i.id}>{i.label}</option>{/each}
            {#if image.id === 'file'}<option value="file">{image.label}</option>{/if}
          </select>
          <label class="file">Choose file…<input type="file" accept="image/*" onchange={(e) => pickFile(name, e)} /></label>
        </div>
      {/each}
      {#each declared.samplers as name (name)}
        <div class="sampler">
          <span class="name">{name}</span>
          <select aria-label="Filter of {name}" value={samplerOf(name).filter} onchange={(e) => setSampler(name, { filter: e.currentTarget.value as SamplerSettings['filter'] })}>
            <option value="linear">linear</option><option value="nearest">nearest</option>
          </select>
          <select aria-label="Wrap of {name}" value={samplerOf(name).wrap} onchange={(e) => setSampler(name, { wrap: e.currentTarget.value as SamplerSettings['wrap'] })}>
            <option value="repeat">repeat</option><option value="clamp-to-edge">clamp</option><option value="mirror-repeat">mirror</option>
          </select>
        </div>
      {/each}
      {#if problem}<p class="problem">{problem}</p>{/if}
    </section>
  {/if}

  <p class="help">Add a field to the uniform struct, or declare a <code>sampler2D</code>, and its control appears here.
    Write <code>// ui: 0..2</code> after a field to set the slider's range, or <code>// ui: color</code> to pick a colour.</p>
</div>

<style>
  .inspector { padding: 4px 16px 18px; }
  section { padding: 10px 0; border-bottom: 1px solid var(--line); }
  h3 { margin: 0 0 6px; font-size: 11px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; color: var(--muted); }
  code { font: 11.5px ui-monospace, Menlo, monospace; }
  button, select, .file { font: inherit; font-size: 12px; padding: 4px 11px; border-radius: 7px; border: 1px solid var(--line); background: var(--panel); color: var(--text); cursor: pointer; }
  select { min-width: 0; }
  input[type='range'], input[type='checkbox'] { accent-color: var(--accent); }
  .transport { display: flex; gap: 8px; align-items: center; }
  .transport label { margin-left: auto; display: flex; gap: 6px; align-items: center; font-size: 12px; color: var(--muted); }
  .scrub { display: flex; gap: 10px; align-items: center; margin-top: 8px; }
  .scrub input { flex: 1; min-width: 0; }
  .scrub code { min-width: 64px; text-align: right; }
  .name { display: flex; flex-direction: column; line-height: 1.25; font-size: 13px; overflow: hidden; text-overflow: ellipsis; }
  .name small { color: var(--muted); font-size: 10.5px; }
  .auto { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) auto; gap: 10px; align-items: center; padding: 4px 0; }
  .auto code { text-align: right; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .auto label { font-size: 12px; display: flex; align-items: center; gap: 4px; }
  .texture { display: grid; grid-template-columns: 40px minmax(0, 1fr) minmax(0, 1.6fr) auto; gap: 10px; align-items: center; padding: 4px 0; }
  .texture img { width: 40px; height: 40px; object-fit: cover; border-radius: 7px; border: 1px solid var(--line); }
  .file input { display: none; }
  .sampler { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 8px; align-items: center; padding: 4px 0; font-size: 12px; }
  .problem { color: #ff453a; font-size: 12px; margin: 6px 0 0; }
  .help { font-size: 12px; line-height: 1.5; color: var(--muted); margin: 12px 0 0; }
</style>
