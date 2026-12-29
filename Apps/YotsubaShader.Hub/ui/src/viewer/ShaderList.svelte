<script lang="ts">
  import { viewer } from './viewer.svelte';
  import { sha16, thumbUrl, type ShaderInfo } from './api';
  import Icon from './Icon.svelte';
  import Projects from './Projects.svelte';

  let search = $state('');
  let choosing = $state(false);
  let hashes = $state<Record<string, string>>({});
  let list: HTMLElement;
  const all = $derived(viewer.project?.shaders ?? []);
  const words = $derived(search.toLowerCase().split(/\s+/).filter(Boolean));
  const found = $derived(all.filter((s) => words.every((w) => `${s.class} ${s.file}`.toLowerCase().includes(w))));
  const folder = (s: ShaderInfo) => s.file.includes('/') ? s.file.slice(0, s.file.lastIndexOf('/')) : '';
  // Files directly in the project come first, then each folder under its name.
  const groups = $derived([...new Set(found.map(folder))].sort().map((name) => ({ name, shaders: found.filter((s) => folder(s) === name) })));

  $effect(() => { for (const s of all) if (!hashes[s.id]) void sha16(s.id).then((h) => { hashes[s.id] = h; }); });

  /** Draws the small image of a shader when it comes into view for the first time. */
  function lazy(node: HTMLElement, id: string) {
    const seen = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) { seen.disconnect(); void sha16(id).then((h) => { if (!viewer.thumbs[h]) viewer.thumb(id); }); } });
    seen.observe(node);
    return { destroy: () => seen.disconnect() };
  }
  /** The arrows go from one shader to the next, showing each one. */
  function arrows(e: KeyboardEvent) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...list.querySelectorAll<HTMLButtonElement>('button.shader')];
    const next = items[items.indexOf(document.activeElement as HTMLButtonElement) + (e.key === 'ArrowDown' ? 1 : -1)];
    if (!next) return;
    e.preventDefault(); next.focus(); next.click();
  }
  function outside(e: PointerEvent) { if (choosing && !(e.target as Element).closest('.project')) choosing = false; }
</script>

<svelte:window onpointerdown={outside} onkeydown={(e) => { if (e.key === 'Escape') choosing = false; }} />

<aside onkeydown={arrows} role="presentation">
  <div class="project">
    <button class="current" aria-expanded={choosing} title={viewer.project?.path} onclick={() => (choosing = !choosing)}>
      <span><strong>{viewer.project?.name}</strong><small>{viewer.opening || viewer.project?.loading ? 'Opening the project' : `${all.length} ${all.length === 1 ? 'shader' : 'shaders'}`}</small></span><Icon name="down" />
    </button>
    {#if choosing}
      <div class="menu">
        <div class="saved"><Projects opened={() => (choosing = false)} /></div>
        <button class="primary" onclick={() => { choosing = false; void viewer.pickProject(); }}>Open another project</button>
      </div>
    {/if}
  </div>
  {#if all.length > 5}<input type="search" bind:value={search} placeholder="Search shaders" aria-label="Search shaders" />{/if}

  <div class="list" bind:this={list}>
    {#each groups as g (g.name)}
      {#if g.name}<h3 title={g.name}>{g.name}</h3>{/if}
      <ul>
        {#each g.shaders as s (`${viewer.project?.path}|${s.id}`)}
          {@const image = viewer.thumbs[hashes[s.id]]}
          {@const c = viewer.compiled[s.id]}
          <li class:on={viewer.main === s.id} use:lazy={s.id}>
            <button class="shader" aria-current={viewer.main === s.id} title={s.file} onclick={() => viewer.choose(s.id)}>
              <span class="thumb">{#if image}<img src={thumbUrl(s.id, image)} alt="" />{/if}</span>
              <span class="text"><strong>{s.name}</strong>{#if c && !c.result.ok}<small class="bad">has errors</small>{:else}<small>{s.file.split('/').at(-1)}</small>{/if}</span>
            </button>
            <button class="icon add" title="Add as a pass, to run after the ones on screen" aria-label="Add {s.name} as a pass" disabled={!viewer.main} onclick={() => viewer.add(s.id)}><Icon name="plus" /></button>
          </li>
        {/each}
      </ul>
    {:else}
      <p>{search ? `No shader matches “${search}”.` : viewer.project?.loading ? 'Looking for shaders' : 'This project has no shaders. A shader is a class with a method marked [ShaderStage]. It will appear here when you add one.'}</p>
    {/each}
  </div>
</aside>

<style>
  aside { display: flex; flex-direction: column; min-height: 0; border-left: 1px solid var(--line); background: var(--panel); }
  .project { position: relative; padding: 8px; border-bottom: 1px solid var(--line); }
  .current { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; border-color: transparent; background: none; padding: 5px 8px; } .current span { display: grid; min-width: 0; } .current strong { font-size: 14px; }
  strong { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } small { color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .bad { color: var(--error); }
  .menu { position: absolute; z-index: 5; top: calc(100% - 4px); right: 8px; width: 380px; display: grid; gap: 8px; padding: 8px; background: var(--bg); border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 12px 32px rgba(0, 0, 0, .35); } .saved { max-height: 320px; overflow: auto; }
  input { margin: 8px 8px 0; flex: none; }
  .list { flex: 1; min-height: 0; overflow: auto; padding: 8px; }
  h3 { font-size: 12px; font-weight: 600; color: var(--muted); margin: 12px 8px 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
  li { display: flex; align-items: center; border-radius: 10px; } li:hover { background: var(--soft); } li.on { background: color-mix(in srgb, var(--accent) 20%, transparent); }
  .shader { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; text-align: left; border: 0; background: none; padding: 5px; border-radius: 10px; } .shader:hover:not(:disabled) { background: none; }
  .thumb { flex: none; width: 72px; height: 45px; border-radius: 6px; overflow: hidden; background: var(--soft); } img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .text { display: grid; min-width: 0; } .add { margin-right: 4px; color: var(--muted); } .add:hover { color: var(--text); }
  p { color: var(--muted); margin: 8px; }
</style>
