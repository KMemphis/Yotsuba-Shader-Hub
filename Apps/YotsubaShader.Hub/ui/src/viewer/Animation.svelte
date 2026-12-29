<script lang="ts">
  import { viewer } from './viewer.svelte';
  import type { Mesh } from './mesh';
  import Icon from './Icon.svelte';

  let { mesh }: { mesh: Mesh } = $props();
  const how = $derived(viewer.playbackOf(mesh)), clip = $derived(mesh.rig!.clips[how.clip]);
  const time = $derived(viewer.poseTimes[mesh.id] ?? 0), running = $derived(viewer.playing && !how.paused && !!clip);
  function toggle() {
    if (running) viewer.setPlayback(mesh, { paused: true });
    else { viewer.setPlayback(mesh, { paused: false }); viewer.playing = true; }
  }
</script>

<div class="animation" role="group" aria-label="Animation of the model">
  <button class="icon" disabled={!clip} title={running ? 'Pause the animation' : 'Play the animation'} aria-label={running ? 'Pause the animation' : 'Play the animation'} onclick={toggle}><Icon name={running ? 'pause' : 'play'} /></button>
  <select class="clip" aria-label="Animation" title={clip?.name ?? 'Without animation'} value={how.clip} onchange={(e) => { viewer.poseTimes[mesh.id] = 0; viewer.setPlayback(mesh, { clip: +e.currentTarget.value }); }}>
    {#each mesh.rig!.clips as c, i}<option value={i}>{c.name}</option>{/each}
    <option value={-1}>Without animation</option>
  </select>
  <input type="range" aria-label="Moment of the animation" min="0" max={clip?.duration || 1} step="any" value={time} disabled={!clip?.duration}
    oninput={(e) => { viewer.poseTimes[mesh.id] = e.currentTarget.valueAsNumber; viewer.setPlayback(mesh, { paused: true }); }}
    onkeydown={(e) => { const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (d && clip) { e.preventDefault(); viewer.poseTimes[mesh.id] = Math.max(0, Math.min(clip.duration, time + d / 30)); viewer.setPlayback(mesh, { paused: true }); } }} />
  <span>{clip ? `${time.toFixed(2)} / ${clip.duration.toFixed(2)} s` : ''}</span>
  <select aria-label="Speed of the animation" title="Speed of the animation" value={how.speed} disabled={!clip} onchange={(e) => viewer.setPlayback(mesh, { speed: +e.currentTarget.value })}>{#each [0.1, 0.25, 0.5, 1, 1.5, 2] as s}<option value={s}>{s}×</option>{/each}</select>
</div>

<style>
  .animation { flex: none; display: flex; align-items: center; gap: 8px; padding: 5px 10px; border-top: 1px solid var(--line); background: var(--panel); }
  .clip { flex: 0 1 240px; } input { flex: 1 1 120px; } span { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; min-width: 96px; text-align: right; }
</style>
