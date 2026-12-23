<script lang="ts">
  import type { Line } from './installState.svelte';

  let { lines, height = '200px' }: { lines: (Line | string)[]; height?: string } = $props();
  let el: HTMLElement | undefined = $state();

  // Follows the newest line unless the person scrolled up to read something.
  let stick = true;
  $effect(() => {
    void lines.length;
    if (el && stick) el.scrollTop = el.scrollHeight;
  });
  const onscroll = () => { stick = !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 30; };
</script>

<div class="log" style:height bind:this={el} {onscroll}>
  {#each lines as l}
    {#if typeof l === 'string'}<div>{l}</div>
    {:else if l.pct !== undefined}
      <div class="dl"><span class="dn">{l.key}</span><span class="bar"><i style:width="{l.pct}%"></i></span><span class="dd">{l.pct === 100 ? l.detail?.replace(/^.* (en|in) /, 'in ') : l.detail}</span></div>
    {:else}<div>{l.text}</div>{/if}
  {/each}
</div>

<style>
  .log { overflow: auto; padding: 12px 14px; border-radius: var(--radius); background: color-mix(in srgb, var(--text) 5%, transparent); font: 12px/1.55 ui-monospace, Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
  .dl { display: grid; grid-template-columns: minmax(0, 1fr) 100px 130px; gap: 10px; align-items: center; margin: 3px 0; }
  .dn { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dd { color: var(--muted); text-align: right; white-space: nowrap; }
  .bar { height: 4px; border-radius: 4px; background: var(--line); overflow: hidden; }
  .bar i { display: block; height: 100%; background: var(--accent); transition: width .25s; }
</style>
