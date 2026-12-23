<script lang="ts">
  import { untrack } from 'svelte';
  import { isColor, type Leaf, type Hint } from './uniforms';

  let { leaf, value, hint, onchange }: { leaf: Leaf; value: number[]; hint?: Hint; onchange: (v: number[]) => void } = $props();

  const t = $derived(leaf.type);
  const color = $derived(isColor(leaf, hint));
  const whole = $derived(t.kind !== 'mat' && t.comp !== 'f32');
  const label = $derived(leaf.path);
  const kind = $derived(
    t.kind === 'mat' ? `${t.cols}×${t.rows}` : t.kind === 'vec' ? `${t.comp} × ${t.n}` : t.comp);

  // The slider's range is fixed when the control appears, so it does not rescale while it is being dragged.
  const fallback = untrack(() => {
    const v = Math.abs(value[0] || 0);
    const max = v <= 1 ? 2 : Math.pow(10, Math.ceil(Math.log10(v * 2)));
    return { min: leaf.type.kind !== 'mat' && leaf.type.comp === 'u32' ? 0 : -max, max };
  });
  const range = $derived.by(() => {
    const min = hint?.min ?? fallback.min, max = hint?.max ?? fallback.max;
    return { min, max, step: hint?.step ?? (whole ? 1 : (max - min) / 200) };
  });

  const num = (text: string) => { const n = Number(text); if (!Number.isFinite(n)) return 0; const v = whole ? Math.trunc(n) : n; return t.kind !== 'mat' && t.comp === 'u32' ? Math.max(0, v) : v; };
  const short = (n: number) => Number((n ?? 0).toFixed(4));
  const set = (i: number, x: number) => { const next = [...value]; next[i] = x; onchange(next); };

  const hex = $derived('#' + [0, 1, 2].map((i) => Math.round(Math.max(0, Math.min(1, value[i] ?? 0)) * 255).toString(16).padStart(2, '0')).join(''));
  function setHex(h: string) {
    const next = [...value];
    [1, 3, 5].forEach((at, i) => (next[i] = parseInt(h.slice(at, at + 2), 16) / 255));
    onchange(next);
  }
  const parts = ['x', 'y', 'z', 'w'];
</script>

<div class="row">
  <span class="name" title={label}>{label}<small>{kind}</small></span>
  {#if t.kind === 'scalar'}
    <div class="inline">
      <input aria-label={label} type="range" min={range.min} max={range.max} step={range.step} value={value[0]} oninput={(e) => set(0, num(e.currentTarget.value))} />
      <input aria-label="{label} value" class="box" type="number" step="any" value={short(value[0])} onchange={(e) => set(0, num(e.currentTarget.value))} />
    </div>
  {:else if color}
    <div class="inline">
      <input aria-label={label} type="color" value={hex} oninput={(e) => setHex(e.currentTarget.value)} />
      <code>{hex}</code>
      {#if t.kind === 'vec' && t.n === 4}<input aria-label="{label} alpha" title="alpha" type="range" min="0" max="1" step="0.01" value={value[3]} oninput={(e) => set(3, Number(e.currentTarget.value))} />{/if}
    </div>
  {:else if t.kind === 'vec'}
    <div class="vec">
      {#each Array.from({ length: t.n }) as _, i}
        <label><span>{parts[i]}</span><input type="number" step={whole ? 1 : 0.1} value={short(value[i])} oninput={(e) => e.currentTarget.value !== '' && set(i, num(e.currentTarget.value))} /></label>
      {/each}
    </div>
  {:else}
    <div class="mat" style:grid-template-columns="repeat({t.cols}, 1fr)">
      {#each Array.from({ length: t.rows }) as _, r}
        {#each Array.from({ length: t.cols }) as __, c}
          <input aria-label="{label} {r},{c}" type="number" step="0.1" value={short(value[c * t.rows + r])} oninput={(e) => e.currentTarget.value !== '' && set(c * t.rows + r, num(e.currentTarget.value))} />
        {/each}
      {/each}
    </div>
  {/if}
</div>

<style>
  .row { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 10px; align-items: center; padding: 4px 0; }
  .name { display: flex; flex-direction: column; line-height: 1.25; font-size: 13px; overflow: hidden; text-overflow: ellipsis; }
  small { color: var(--muted); font: 10px ui-monospace, Menlo, monospace; }
  input { font: inherit; font-size: 12px; min-width: 0; }
  input[type='number'] { width: 100%; padding: 3px 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--panel); color: var(--text); }
  input[type='range'] { accent-color: var(--accent); flex: 1; }
  input[type='color'] { width: 44px; height: 26px; padding: 0; border: 1px solid var(--line); border-radius: 6px; background: none; flex: none; }
  .inline { display: flex; gap: 8px; align-items: center; }
  .inline .box { width: 76px; flex: none; }
  code { font: 11px ui-monospace, Menlo, monospace; color: var(--muted); }
  .vec { display: flex; gap: 6px; }
  .vec label { display: flex; align-items: center; gap: 4px; flex: 1; min-width: 0; font-size: 10px; color: var(--muted); }
  .mat { display: grid; gap: 4px; }
</style>
