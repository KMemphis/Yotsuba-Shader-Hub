<script lang="ts">
  import { viewer } from './viewer.svelte';
  import { pickFile } from './api';
  import { unlock } from './live';
  import Icon from './Icon.svelte';

  const m = $derived(viewer.music), song = $derived(viewer.song), length = $derived(song?.duration ?? 0);
  const running = $derived(viewer.songPlaying && viewer.playing && !!song);
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  async function pick() { unlock(); try { const a = await pickFile('music'); if (a) viewer.useSong(a); } catch (e) { viewer.failure = (e as Error).message; } }
  function toggle() { if (running) viewer.songPlaying = false; else { viewer.songPlaying = true; viewer.playing = true; viewer.wake(); } viewer.redraw(); }
</script>

<div class="song" role="group" aria-label="Music">
  {#if m}
    <button class="icon" disabled={!song} title={running ? 'Pause the music' : 'Play the music'} aria-label={running ? 'Pause the music' : 'Play the music'} onclick={toggle}><Icon name={running ? 'pause' : 'play'} /></button>
    <span class="name" title={m.asset.name}>{m.asset.name}</span>
    <input class="where" type="range" min="0" max={length || 1} step="any" value={viewer.songTime} disabled={!song} aria-label="Moment of the song" oninput={(e) => viewer.seekSong(e.currentTarget.valueAsNumber)} />
    <span class="time">{song ? `${clock(viewer.songTime)} / ${clock(length)}` : 'Reading the song'}</span>
    <input class="volume" type="range" min="0" max="1" step="0.01" value={m.volume} aria-label="Volume" title="Volume. The shader hears the song at full volume." oninput={(e) => viewer.setVolume(e.currentTarget.valueAsNumber)} />
    <button onclick={pick}>Change</button>
  {:else}
    <Icon name="music" /><span class="ask">This shader listens to music. Choose a song, or drop it on the image.</span><button class="primary" onclick={pick}>Choose a song</button>
  {/if}
</div>

<style>
  .song { flex: none; display: flex; align-items: center; gap: 8px; padding: 5px 10px; border-top: 1px solid var(--line); background: var(--panel); }
  .name { flex: 0 1 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .where { flex: 1 1 120px; } .volume { width: 80px; } .time { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; } .ask { flex: 1; color: var(--muted); }
</style>
