<script lang="ts">
  import { viewer } from './viewer.svelte';
  import Icon from './Icon.svelte';

  let { opened = () => {} }: { opened?: () => void } = $props();
  const folder = (path: string) => path.replace(/[\\/][^\\/]*$/, '');
  async function open(path: string) { await viewer.open(path); if (!viewer.failure) opened(); }
</script>

<ul>
  {#each viewer.recent as p (p.path)}
    <li class:on={p.path === viewer.project?.path}>
      <button class="open" disabled={!p.exists || viewer.opening} onclick={() => open(p.path)} title={p.path}>
        <strong>{p.name}</strong><small class="path"><bdi>{p.exists ? folder(p.path) : 'The file is no longer there'}</bdi></small>
      </button>
      <small>{p.shaders} {p.shaders === 1 ? 'shader' : 'shaders'}</small>
      <button class="icon" title="Remove from this list. The project is not touched." aria-label="Remove {p.name} from the list" onclick={() => viewer.forget(p.path)}><Icon name="close" /></button>
    </li>
  {/each}
</ul>

<style>
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
  li { display: flex; align-items: center; gap: 6px; border-radius: var(--radius); padding-right: 4px; } li:hover { background: var(--soft); } li.on { background: color-mix(in srgb, var(--accent) 16%, transparent); }
  .open { flex: 1; min-width: 0; display: grid; text-align: left; border: 0; background: none; padding: 7px 10px; } .open:hover:not(:disabled) { background: none; }
  strong { font-weight: 600; } small { color: var(--muted); font-size: 12px; white-space: nowrap; }
  /* The end of a path says more than its start, so the start is what gets cut. */
  .path { direction: rtl; text-align: left; overflow: hidden; text-overflow: ellipsis; }
</style>
