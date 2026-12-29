<script lang="ts">
  import { viewer, type Pass, type Variant } from './viewer.svelte';
  import Icon from './Icon.svelte';

  let { pass }: { pass: Pass } = $props();
  const list = $derived(viewer.variants[pass.id] ?? []), now = $derived(viewer.variantOf(pass));
  let naming = $state<string | null>(null), name = $state('');
  const focus = (n: HTMLInputElement) => { n.focus(); n.select(); };
  function start(v?: Variant) { naming = v?.id ?? 'new'; name = v?.name ?? `Variant ${list.length + 1}`; }
  function done() {
    if (naming === null) return;
    const id = naming, v = list.find((x) => x.id === id);
    naming = null;
    if (!name.trim()) return;
    if (v) viewer.renameVariant(v, name); else if (id === 'new') viewer.saveVariant(pass, name.trim());
  }
  const key = (e: KeyboardEvent) => { if (e.key === 'Enter') done(); else if (e.key === 'Escape') { e.stopPropagation(); naming = null; } };

  const others = $derived((viewer.project?.shaders ?? []).filter((s) => s.id !== viewer.main));
  const value = $derived(!viewer.compare ? '' : viewer.compare.kind === 'variant' ? `variant:${viewer.compare.variant}` : viewer.compare.kind === 'code' ? 'code' : `shader:${viewer.compare.shader}`);
  function choose(v: string) {
    viewer.setCompare(!v ? null : v === 'code' ? { kind: 'code', shader: pass.id } : v.startsWith('variant:') ? { kind: 'variant', shader: pass.id, variant: v.slice(8) } : { kind: 'shader', shader: v.slice(7) });
  }
</script>

{#snippet field()}<input class="name" aria-label="Name of the variant" bind:value={name} use:focus onblur={done} onkeydown={key} />{/snippet}

<div class="variants">
  <h3>Variants</h3>
  <ul>
    {#each list as v (v.id)}
      {@const on = now?.variant.id === v.id}
      <li class:on>
        {#if naming === v.id}{@render field()}
        {:else}
          <button class="chip" aria-pressed={on} title={on && now?.changed ? 'Go back to the saved values' : 'Use these values'} onclick={() => viewer.wearVariant(pass, v)} ondblclick={() => start(v)}>{v.name}{#if on && now?.changed}<em>edited</em>{/if}</button>
          {#if on}
            {#if now?.changed}<button class="icon" title="Save the changes in {v.name}" aria-label="Save the changes in {v.name}" onclick={() => viewer.updateVariant(pass, v)}><Icon name="check" /></button>{/if}
            <button class="icon" title="Change the name" aria-label="Change the name of {v.name}" onclick={() => start(v)}><Icon name="pencil" /></button>
            <button class="icon" title="Delete this variant" aria-label="Delete {v.name}" onclick={() => viewer.dropVariant(pass, v)}><Icon name="close" /></button>
          {/if}
        {/if}
      </li>
    {/each}
    {#if naming === 'new'}<li class="on">{@render field()}</li>{/if}
  </ul>
  <button class="plain" title="Save the values on screen with a name" onclick={() => start()}><Icon name="plus" />Save</button>
  <button class="plain" title="Move the values at random, within their limits" onclick={() => viewer.surprise(pass)}><Icon name="dice" />Surprise me</button>
  {#if viewer.canUndo(pass)}<button class="plain" title="Go back to the values before the last surprise" onclick={() => viewer.undoSurprise(pass)}><Icon name="reset" />Undo</button>{/if}
  <label title="Another image at the other side of a line you can drag"><Icon name="split" />
    <select {value} aria-label="Compare with" onchange={(e) => choose(e.currentTarget.value)}>
      <option value="">{value ? 'Stop comparing' : 'Compare with…'}</option>
      <option value="code">Its values in the code</option>
      {#if list.length}<optgroup label="Variants">{#each list as v (v.id)}<option value={`variant:${v.id}`}>{v.name}</option>{/each}</optgroup>{/if}
      {#if others.length}<optgroup label="Another shader">{#each others as s (s.id)}<option value={`shader:${s.id}`}>{s.name}</option>{/each}</optgroup>{/if}
    </select></label>
</div>

<style>
  .variants { display: flex; align-items: center; gap: 8px; padding: 5px 12px; border-bottom: 1px solid var(--line); min-width: 0; } h3 { font-size: 13px; font-weight: 600; margin: 0; }
  ul { list-style: none; margin: 0; padding: 0; display: flex; gap: 6px; overflow-x: auto; min-width: 0; } ul:empty { display: none; }
  li { display: flex; align-items: center; flex: none; border: 1px solid var(--line); border-radius: 8px; } li.on { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 16%, transparent); }
  .chip { border: 0; background: none; padding: 3px 10px; white-space: nowrap; } em { margin-left: 6px; font-style: normal; font-size: 12px; color: var(--muted); } .name { width: 120px; border: 0; background: none; }
  .plain { display: inline-flex; gap: 5px; align-items: center; flex: none; padding: 3px 9px; }
  label { margin-left: auto; display: flex; align-items: center; gap: 6px; flex: none; color: var(--muted); } label select { width: 170px; color: var(--text); }
</style>
