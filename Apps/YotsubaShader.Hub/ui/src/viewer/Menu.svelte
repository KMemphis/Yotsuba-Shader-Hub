<script lang="ts">
  // A button that opens a small panel under it.
  import type { Snippet } from 'svelte';
  import Icon, { type IconName } from './Icon.svelte';

  let { icon, title, on = false, open = $bindable(false), width = 280, children }: { icon: IconName; title: string; on?: boolean; open?: boolean; width?: number; children: Snippet } = $props();
  let root = $state<HTMLElement>(), panel = $state<HTMLElement>();
  // It stays inside the window, whatever the place of the button.
  let shift = $state(0);
  $effect(() => { if (!open || !panel) { shift = 0; return; } const r = panel.getBoundingClientRect(), box = root!.closest('.stage')!.getBoundingClientRect(); shift = Math.min(0, box.right - 8 - r.right + shift); });
</script>

<svelte:window onpointerdown={(e) => { if (open && !root?.contains(e.target as Node)) open = false; }} onkeydown={(e) => { if (e.key === 'Escape' && open) open = false; }} />
<div class="menu" bind:this={root}>
  <button class="icon" class:on={on || open} aria-expanded={open} {title} aria-label={title} onclick={() => (open = !open)}><Icon name={icon} /></button>
  {#if open}<div class="panel" bind:this={panel} style:width={`${width}px`} style:left={`${shift}px`} role="group" aria-label={title}>{@render children()}</div>{/if}
</div>

<style>
  .menu { position: relative; flex: none; }
  .panel { position: absolute; z-index: 6; top: calc(100% + 6px); max-height: min(560px, 70vh); overflow: auto; padding: 12px; background: var(--bg); border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 12px 32px rgba(0, 0, 0, .35); display: grid; gap: 8px; }
</style>
