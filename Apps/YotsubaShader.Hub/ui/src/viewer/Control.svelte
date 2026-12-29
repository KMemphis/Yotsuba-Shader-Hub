<script lang="ts">
  import { autosFor, defaultValue, isColor, sourceOf, type AutoId, type Hint, type Leaf } from './values';
  import type { Settings } from './resolve';
  import Icon from './Icon.svelte';

  let { leaf, hint, settings, edit, unused = false }: { leaf: Leaf; unused?: boolean; hint?: Hint; settings: Settings; edit: (change: (s: Settings) => void) => void } = $props();

  const autos = $derived(autosFor(leaf));
  const source = $derived(sourceOf(leaf, hint, settings));
  const value = $derived(settings.values[leaf.path] ?? defaultValue(leaf, hint));
  const t = $derived(leaf.type);
  const integer = $derived(t.kind !== 'mat' && t.comp !== 'f32');
  const color = $derived(isColor(leaf, hint));
  const touched = $derived(!!settings.values[leaf.path] || !!settings.sources[leaf.path]);
  // Without a range in the code, the slider grows with the value.
  const reach = $derived.by(() => { const m = Math.max(...value.map(Math.abs)); return m <= 1 ? 1 : m <= 10 ? 10 : 10 ** Math.ceil(Math.log10(m)); });
  const min = $derived(hint?.min ?? (integer ? (t.kind !== 'mat' && t.comp === 'u32' ? 0 : -reach) : value.some((v) => v < 0) || t.kind === 'vec' ? -reach : 0));
  const max = $derived(hint?.max ?? reach * (integer && reach === 1 ? 10 : 1));
  const step = $derived(hint?.step ?? (integer ? 1 : Math.max(0.001, +((max - min) / 400).toPrecision(1))));

  const set = (i: number, v: number) => { if (Number.isFinite(v)) edit((s) => { const next = [...value]; next[i] = v; s.values[leaf.path] = next; }); };
  const setAll = (v: number[]) => edit((s) => { s.values[leaf.path] = v; });
  const choose = (id: string) => edit((s) => { s.sources[leaf.path] = id as AutoId | 'manual'; });
  const reset = () => edit((s) => { delete s.values[leaf.path]; delete s.sources[leaf.path]; });
  const hex = $derived('#' + value.slice(0, 3).map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0')).join(''));
  const show = (v: number) => +v.toFixed(4);
  const label = $derived(leaf.path);
</script>

<div class="row">
  <span class="label" class:unused title={[leaf.path, unused ? 'The shader does not use it, so changing it has no effect.' : '', hint?.text].filter(Boolean).join('\n')}>{label}{#if unused}<small>not used</small>{/if}</span>
  <div class="field">
    {#if source !== 'manual'}
      <select class="whole" aria-label="Source of {label}" title="Where the value comes from" value={source} onchange={(e) => choose(e.currentTarget.value)}>
        {#each autos as a}<option value={a.id}>{a.label}</option>{/each}<option value="manual">Set by hand</option>
      </select>
    {:else if t.kind === 'mat'}
      <div class="matrix" style:grid-template-columns={`repeat(${t.cols}, 1fr)`}>
        {#each { length: t.rows } as _, r}{#each { length: t.cols } as _, c}<input type="number" step="0.1" aria-label="{label} row {r + 1} column {c + 1}" value={show(value[c * t.rows + r])} onchange={(e) => set(c * t.rows + r, e.currentTarget.valueAsNumber)} />{/each}{/each}
      </div>
    {:else if color}
      <input type="color" aria-label={label} value={hex} oninput={(e) => { const v = e.currentTarget.value; setAll([...[1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16) / 255), ...value.slice(3)]); }} />
      <code>{hex}</code>
      {#if value.length > 3}<input type="range" min="0" max="1" step="0.01" title="Alpha" aria-label="{label} alpha" value={value[3]} oninput={(e) => set(3, e.currentTarget.valueAsNumber)} />{/if}
    {:else}
      <div class="numbers">
        {#each value as v, i}
          <div class="number">
            <input type="range" {min} {max} {step} aria-label={value.length > 1 ? `${label} ${'xyzw'[i]}` : label} value={v} oninput={(e) => set(i, e.currentTarget.valueAsNumber)} />
            <input type="number" {step} aria-label={value.length > 1 ? `${label} ${'xyzw'[i]} value` : `${label} value`} value={show(v)} onchange={(e) => set(i, e.currentTarget.valueAsNumber)} />
          </div>
        {/each}
      </div>
    {/if}
  </div>
  {#if autos.length && source === 'manual'}
    <span class="source"><Icon name="clock" /><select aria-label="Source of {label}" title="Where the value comes from" value={source} onchange={(e) => choose(e.currentTarget.value)}>
      <option value="manual">Set by hand</option>{#each autos as a}<option value={a.id}>{a.label}</option>{/each}
    </select></span>
  {/if}
  <button class="icon" class:none={!touched} title="Back to the default" aria-label="Reset {label}" onclick={reset}><Icon name="reset" /></button>
</div>

<style>
  .row { display: grid; grid-template-columns: minmax(70px, 28%) minmax(0, 1fr) auto auto; gap: 6px; align-items: center; min-height: 28px; }
  .label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .field { display: flex; align-items: center; gap: 6px; min-width: 0; } .whole { width: 100%; } .unused { color: var(--muted); } small { margin-left: 6px; color: var(--muted); font-style: italic; }
  .numbers { flex: 1; min-width: 0; display: grid; gap: 2px; } .number { display: grid; grid-template-columns: minmax(0, 1fr) 58px; gap: 6px; align-items: center; }
  input[type='color'] { flex: none; } .field > input[type='range'] { flex: 1; }
  .source { position: relative; width: 26px; height: 26px; display: grid; place-items: center; border-radius: var(--radius); color: var(--muted); } .source:hover { background: var(--soft); color: var(--text); } .source:focus-within { outline: 2px solid var(--accent); }
  .source select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; } .source option { color: var(--text); background: var(--panel); }
  .matrix { display: grid; gap: 2px; flex: 1; } .matrix input { width: 100%; padding: 0 3px; font-size: .85em; }
  code { font: .9em var(--mono); color: var(--muted); } .none { visibility: hidden; }
  input[type='number']::-webkit-inner-spin-button { display: none; }
</style>
