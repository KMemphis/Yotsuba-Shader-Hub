<script lang="ts">
  import { viewer, type Pass } from './viewer.svelte';
  import { dropKey, moment, type Ease, type Key, type Timeline } from './tracks';
  import Icon from './Icon.svelte';

  let { pass, line }: { pass: Pass; line: Timeline } = $props();
  const now = $derived(moment(viewer.time, line.length));
  let lanes = $state<HTMLElement>(), moving = $state<{ path: string; key: Key } | null>(null);
  const at = (e: PointerEvent) => { const r = lanes!.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * line.length; };
  function seek(e: PointerEvent) { if (e.type === 'pointerdown') (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); else if (!e.buttons) return; viewer.playing = false; viewer.seek(Math.min(at(e), line.length - 0.001)); }
  function place(path: string, key: Key, t: number) {
    const to = +Math.max(0, Math.min(line.length - 0.001, t)).toFixed(3);
    viewer.editTimeline(pass, (l) => { const k = l.tracks[path]?.find((x) => x.t === key.t); if (k) { k.t = to; l.tracks[path].sort((a, b) => a.t - b.t); } });
    return to;
  }
  function drag(e: PointerEvent) { if (moving && e.buttons) { const t = place(moving.path, moving.key, at(e)); moving = { ...moving, key: { ...moving.key, t } }; } }
  function keys(e: KeyboardEvent, path: string, key: Key) {
    if (e.key === 'Delete' || e.key === 'Backspace') viewer.editTimeline(pass, (l) => dropKey(l, path, key));
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') place(path, key, key.t + (e.key === 'ArrowRight' ? 0.1 : -0.1));
    else return;
    e.preventDefault();
  }
  const color = (v: number[]) => (v.length >= 3 ? `rgb(${v.slice(0, 3).map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255)).join(' ')})` : 'var(--accent)');
  const show = (v: number[]) => v.map((x) => +x.toFixed(3)).join(', ');
</script>

<div class="timeline" role="group" aria-label="Timeline of the uniforms">
  <div class="head">
    <strong>Timeline</strong>
    <label>Repeats every <input type="number" min="0.2" max="120" step="0.5" value={line.length} onchange={(e) => { const v = e.currentTarget.valueAsNumber; if (v >= 0.2) viewer.editTimeline(pass, (l) => { const k = Math.min(120, v) / l.length; for (const t of Object.values(l.tracks)) for (const x of t) x.t = +(x.t * k).toFixed(3); l.length = Math.min(120, v); }); }} /> s</label>
    <select aria-label="Movement between keys" title="Movement between keys" value={line.ease} onchange={(e) => { const ease = e.currentTarget.value as Ease; viewer.editTimeline(pass, (l) => { l.ease = ease; }); }}><option value="smooth">Smooth</option><option value="linear">Straight</option><option value="step">Jumps</option></select>
    <span>{now.toFixed(2)} s</span>
  </div>
  <div class="rows">
    <div class="names">{#each Object.keys(line.tracks) as path (path)}<div><b title={path}>{path}</b><button class="icon" title="Stop animating {path}" aria-label="Stop animating {path}" onclick={() => viewer.editTimeline(pass, (l) => { delete l.tracks[path]; })}><Icon name="close" /></button></div>{/each}</div>
    <div class="lanes" bind:this={lanes} role="slider" tabindex="0" aria-label="Moment of the timeline" aria-valuemin="0" aria-valuemax={line.length} aria-valuenow={now}
      onpointerdown={seek} onpointermove={(e) => { if (!moving) seek(e); }} onkeydown={(e) => { const d = e.key === 'ArrowRight' ? 0.1 : e.key === 'ArrowLeft' ? -0.1 : 0; if (d && e.target === e.currentTarget) { e.preventDefault(); viewer.playing = false; viewer.seek(moment(now + d, line.length)); } }}>
      {#each Object.entries(line.tracks) as [path, list] (path)}
        <div class="lane">{#each list as k, i (i)}
          <button class="key" style:left={`${(k.t / line.length) * 100}%`} style:background={color(k.v)} title={`${show(k.v)} at ${k.t.toFixed(2)} s. Drag it, or press Delete.`} aria-label={`${path}, ${show(k.v)} at ${k.t.toFixed(2)} seconds`}
            onpointerdown={(e) => { e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); moving = { path, key: { ...k } }; }} onpointermove={drag} onpointerup={() => (moving = null)} onclick={() => { viewer.playing = false; viewer.seek(k.t); }} onkeydown={(e) => keys(e, path, k)} ondblclick={() => viewer.editTimeline(pass, (l) => dropKey(l, path, k))}></button>{/each}</div>
      {/each}
      <i style:left={`${(now / line.length) * 100}%`}></i>
    </div>
  </div>
</div>

<style>
  .timeline { flex: none; border-top: 1px solid var(--line); background: var(--panel); padding: 6px 12px 8px; }
  .head { display: flex; align-items: center; gap: 12px; margin-bottom: 4px; } strong { font-weight: 600; } label { color: var(--muted); } label input { width: 58px; } .head span { margin-left: auto; color: var(--muted); font-variant-numeric: tabular-nums; }
  .rows { display: grid; grid-template-columns: minmax(80px, 170px) minmax(0, 1fr); gap: 14px; max-height: 128px; overflow-y: auto; overflow-x: hidden; padding-right: 8px; } .names div { height: 26px; display: flex; align-items: center; justify-content: space-between; } .names .icon { height: 24px; width: 24px; } b { font-weight: 400; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .lanes { position: relative; cursor: col-resize; touch-action: none; border-radius: 4px; } .lane { position: relative; height: 26px; } .lane::before { content: ''; position: absolute; inset: 12px 0 auto; height: 2px; background: var(--line); }
  .key { position: absolute; top: 7px; width: 12px; height: 12px; margin-left: -6px; padding: 0; border-radius: 2px; border: 1px solid var(--text); transform: rotate(45deg); cursor: grab; touch-action: none; }
  i { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: var(--error); pointer-events: none; }
</style>
