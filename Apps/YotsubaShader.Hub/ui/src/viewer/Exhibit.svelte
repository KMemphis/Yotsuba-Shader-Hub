<script lang="ts">
  // Goes through every shader of the project, one after another, over the whole screen.
  import { onMount } from 'svelte';
  import { viewer } from './viewer.svelte';
  import { fullScreen } from './api';
  import Icon from './Icon.svelte';

  let { close }: { close: () => void } = $props();
  let seconds = $state(8), running = $state(true), awake = $state(true), timer = 0, sleep = 0, moving = false;
  const list = viewer.project!.shaders.map((s) => s.id), first = viewer.main, view = viewer.modelView;
  const works = (id: string) => !!viewer.compiled[id]?.module && viewer.compiled[id].result.ok;

  /** The next one that works, in the direction of `step`. */
  async function find(from: string, step: number): Promise<string | null> {
    for (let i = 1, at = list.indexOf(from); i <= list.length; i++) { const id = list[(at + i * step + list.length * i) % list.length]; await viewer.prepare(id); if (works(id)) return id; }
    return null;
  }
  async function go(step: number) {
    if (moving) return;
    moving = true;
    const id = await find(viewer.main, step);
    moving = false;
    if (id && id !== viewer.main) viewer.choose(id);
    wait(); stir();
    // The one after is made ready while this one is on screen.
    if (id) void find(id, 1);
  }
  function wait() { clearTimeout(timer); if (running) timer = window.setTimeout(() => void go(1), seconds * 1000); }
  function stir() { awake = true; clearTimeout(sleep); sleep = window.setTimeout(() => (awake = false), 2500); }
  function keys(e: KeyboardEvent) {
    if (e.key === 'ArrowRight') void go(1); else if (e.key === 'ArrowLeft') void go(-1); else if (e.key === ' ') { running = !running; wait(); stir(); } else return;
    e.preventDefault(); e.stopPropagation();
  }
  onMount(() => {
    viewer.playing = true; viewer.modelView = 'shader'; viewer.lens = false; viewer.setCompare(null);
    let native = true, gone = false;
    void fullScreen(true).catch(() => false).then((done) => { native = done; if (!done && !gone) void document.documentElement.requestFullscreen?.().catch(() => {}); });
    const left = () => { if (!document.fullscreenElement) close(); };
    document.addEventListener('fullscreenchange', left);
    window.addEventListener('keydown', keys, true);
    if (works(first)) { wait(); void find(first, 1); } else void go(1);
    stir();
    return () => {
      gone = true; clearTimeout(timer); clearTimeout(sleep);
      document.removeEventListener('fullscreenchange', left); window.removeEventListener('keydown', keys, true);
      if (native) void fullScreen(false).catch(() => {}); else if (document.fullscreenElement) void document.exitFullscreen();
      viewer.modelView = view;
      if (viewer.info(first)) viewer.choose(first);
    };
  });
</script>

<svelte:window onpointermove={stir} />
<div class="exhibit" class:awake>
  <strong>{viewer.title(viewer.main)}</strong>
  <div>
    <button class="icon" title="Previous shader" aria-label="Previous shader" onclick={() => go(-1)}><Icon name="back" /></button>
    <button class="icon" title={running ? 'Stay on this one' : 'Go on'} aria-label={running ? 'Stay on this one' : 'Go on'} onclick={() => { running = !running; wait(); }}><Icon name={running ? 'pause' : 'play'} /></button>
    <button class="icon" title="Next shader" aria-label="Next shader" onclick={() => go(1)}><Icon name="next" /></button>
    <select aria-label="Seconds for each shader" title="Seconds for each shader" bind:value={seconds} onchange={wait}>{#each [3, 5, 8, 12, 20, 30] as s}<option value={s}>{s} s</option>{/each}</select>
    <button class="icon" title="Leave (Esc)" aria-label="Leave" onclick={close}><Icon name="close" /></button>
  </div>
</div>

<style>
  .exhibit { position: absolute; inset: auto 0 0; z-index: 4; display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 60px 32px 26px; color: #fff; background: linear-gradient(transparent, rgba(0, 0, 0, .6)); opacity: 0; transition: opacity .5s; pointer-events: none; } .awake { opacity: 1; pointer-events: auto; }
  strong { font-size: 26px; font-weight: 600; letter-spacing: -.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } div div { display: flex; gap: 4px; align-items: center; flex: none; } select { background-color: rgba(0, 0, 0, .4); }
  @media (prefers-reduced-motion: reduce) { .exhibit { transition: none; } }
</style>
