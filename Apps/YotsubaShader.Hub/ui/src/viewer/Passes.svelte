<script lang="ts">
  import { viewer } from './viewer.svelte';
  import Icon from './Icon.svelte';

  let { jump }: { jump: (name: string) => void } = $props();

  const plan = $derived(viewer.plans.find((p) => p.item.key === viewer.selected));
  const parts = $derived(plan ? [plan.geometry !== 'none' && 'Model', plan.leaves.size > 0 && 'Uniforms', plan.textures.size > 0 && 'Textures', plan.buffers.length > 0 && 'Buffers', 'Drawing'].filter((x) => x !== false) : []);
  let dragging = $state<string | null>(null);
  const ms = (v: number) => (v < 0.1 ? '< 0.1 ms' : `${v.toFixed(v < 10 ? 1 : 0)} ms`);
  const many = $derived(viewer.passes.length > 1);
  function drop(to: string) { if (dragging) viewer.move(dragging, viewer.passes.findIndex((p) => p.key === to)); dragging = null; }
</script>

<div class="passes">
  <h3>Passes</h3>
  <ol>
    {#each viewer.passes as p, i (p.key)}
      {@const c = viewer.compiled[p.id]}
      <li class:on={viewer.selected === p.key} class:off={!p.enabled} class:drag={dragging === p.key} draggable={many}
        ondragstart={() => (dragging = p.key)} ondragover={(e) => { if (dragging) e.preventDefault(); }} ondrop={(e) => { if (dragging) { e.preventDefault(); e.stopPropagation(); drop(p.key); } }} ondragend={() => (dragging = null)}>
        <button class="name" aria-pressed={viewer.selected === p.key} onclick={() => (viewer.selected = p.key)}><span>{i + 1}</span><b>{viewer.title(p.id)}</b>{#if c && !c.result.ok}<em>error</em>{:else if p.enabled && viewer.gpuTimes?.has(p.key)}<small title="Time of the graphics card in each frame">{ms(viewer.gpuTimes.get(p.key)!)}</small>{/if}</button>
        {#if many && viewer.selected === p.key}
          <button class="icon" title="Run earlier" aria-label="Run earlier" disabled={i === 0} onclick={() => viewer.move(p.key, i - 1)}><Icon name="back" /></button>
          <button class="icon" title="Run later" aria-label="Run later" disabled={i === viewer.passes.length - 1} onclick={() => viewer.move(p.key, i + 1)}><Icon name="next" /></button>
          <button class="icon" title={p.enabled ? 'Skip this pass' : 'Run this pass'} aria-label={p.enabled ? 'Skip this pass' : 'Run this pass'} onclick={() => viewer.toggle(p.key)}><Icon name={p.enabled ? 'eye' : 'off'} /></button>
          {#if p.id !== viewer.main || viewer.passes.findIndex((x) => x.id === viewer.main) !== i}<button class="icon" title="Remove this pass" aria-label="Remove this pass" onclick={() => viewer.remove(p.key)}><Icon name="close" /></button>{/if}
        {/if}
      </li>
    {/each}
  </ol>
  {#if !many}<p>Press + on another shader to run it after this one.</p>{/if}
  <nav aria-label="Settings">{#each parts as name}<button class="link" onclick={() => jump(name)}>{name}</button>{/each}</nav>
</div>

<style>
  .passes { display: flex; align-items: center; gap: 10px; padding: 6px 12px; border-bottom: 1px solid var(--line); min-width: 0; } h3 { font-size: 13px; font-weight: 600; margin: 0; }
  ol { list-style: none; margin: 0; padding: 0; display: flex; gap: 6px; overflow-x: auto; min-width: 0; }
  li { display: flex; align-items: center; flex: none; border: 1px solid var(--line); border-radius: 8px; } li.on { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 16%, transparent); } li.off b { opacity: .5; text-decoration: line-through; } li.drag { opacity: .4; }
  .name { border: 0; background: none; padding: 3px 10px; display: flex; gap: 7px; align-items: center; } .name:hover:not(:disabled) { background: none; } b { font-weight: 500; } span, p { color: var(--muted); } small { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; } em { color: var(--error); font-style: normal; font-size: 12px; }
  nav { margin-left: auto; display: flex; gap: 12px; flex: none; } @container (min-width: 1240px) { nav { display: none; } }
  p { flex: 0 100 auto; margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
