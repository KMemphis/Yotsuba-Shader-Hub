<script lang="ts">
  import type { Lens } from './viewer.svelte';
  let { lens, x, y }: { lens: Lens; /** The pointer, in the box of the image. */ x: number; y: number } = $props();
  let canvas = $state<HTMLCanvasElement>(), box = $state<HTMLElement>(), tall = $state(300);
  const middle = $derived((Math.floor(lens.side / 2) * lens.side + Math.floor(lens.side / 2)) * 4), pixel = $derived([...lens.pixels.slice(middle, middle + 4)]);
  const bad = (v: number) => !Number.isFinite(v);
  const notes = $derived([pixel.some(Number.isNaN) && 'NaN: the shader divided by zero or took the root of a negative number', pixel.some((v) => v === Infinity) && 'Infinite', pixel.slice(0, 3).some((v) => v > 1 && Number.isFinite(v)) && 'Above 1: the screen cuts it', pixel.slice(0, 3).some((v) => v < 0) && 'Below 0: the screen shows it as 0'].filter(Boolean));
  const text = (v: number) => (Number.isNaN(v) ? 'NaN' : !Number.isFinite(v) ? (v > 0 ? '∞' : '−∞') : Math.abs(v) >= 1000 ? v.toPrecision(5) : v.toFixed(4));
  const hex = $derived(pixel.slice(0, 3).some(bad) ? '' : '#' + pixel.slice(0, 3).map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join(''));
  $effect(() => {
    const c = canvas?.getContext('2d'), n = lens.side;
    if (!c) return;
    const d = c.createImageData(n, n);
    for (let i = 0; i < n * n; i++) {
      const p = lens.pixels.subarray(i * 4, i * 4 + 4), broken = p[0] !== -Infinity && [p[0], p[1], p[2]].some(bad);
      // Broken pixels are painted in magenta, which does not go unnoticed.
      d.data.set(p[3] === -Infinity ? [128, 128, 128, 60] : broken ? [255, 0, 255, 255] : [p[0] * 255, p[1] * 255, p[2] * 255, 255], i * 4);
    }
    c.putImageData(d, 0, 0);
  });
  const W = 190, left = $derived(x + 22 + W > (box?.offsetParent?.clientWidth ?? 1e9) ? x - 22 - W : x + 22), top = $derived(Math.max(6, Math.min(y - 60, (box?.offsetParent?.clientHeight ?? 1e9) - tall - 6)));
</script>

<div class="lens" bind:this={box} bind:offsetHeight={tall} style:left={`${left}px`} style:top={`${top}px`}>
  <div class="zoom"><canvas bind:this={canvas} width={lens.side} height={lens.side}></canvas><i style:width={`${100 / lens.side}%`} style:height={`${100 / lens.side}%`}></i></div>
  <dl>{#each pixel as v, i}<div><dt>{'RGBA'[i]}</dt><dd class:bad={bad(v)} class:warn={i < 3 && Number.isFinite(v) && (v > 1 || v < 0)}>{text(v)}</dd></div>{/each}</dl>
  <p>{hex}{hex ? ' · ' : ''}{lens.x}, {lens.y}</p>
  {#each notes as n}<p class="note">{n}</p>{/each}
</div>

<style>
  .lens { position: absolute; z-index: 3; width: 190px; padding: 8px; border-radius: 10px; background: rgba(18, 18, 20, .94); color: #fff; pointer-events: none; font-size: 12px; box-shadow: 0 8px 24px rgba(0, 0, 0, .4); }
  .zoom { position: relative; aspect-ratio: 1; } canvas { width: 100%; height: 100%; image-rendering: pixelated; border-radius: 5px; display: block; } i { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); outline: 2px solid #fff; box-shadow: 0 0 0 3px #000; }
  dl { display: grid; grid-template-columns: 1fr 1fr; gap: 1px 10px; margin: 8px 0 4px; font: 12px var(--mono); } dl div { display: flex; justify-content: space-between; } dt { opacity: .6; } dd { margin: 0; } .warn { color: #ffd60a; } .bad { color: #ff6961; } p { margin: 0; opacity: .75; font-variant-numeric: tabular-nums; } .note { opacity: 1; margin-top: 4px; color: #ffd60a; }
</style>
