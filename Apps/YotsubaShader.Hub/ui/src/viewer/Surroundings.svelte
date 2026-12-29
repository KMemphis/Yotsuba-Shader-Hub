<script lang="ts">
  import { viewer } from './viewer.svelte';
  import { pickFile } from './api';

  let failed = $state('');
  const e = $derived(viewer.environment);
  const list = $derived(e && !viewer.environments.some((x) => x.id === e.asset.id) ? [{ ...e.asset, folder: '' }, ...viewer.environments] : viewer.environments);
  async function pick() { try { const a = await pickFile('environment'); if (a) { viewer.setEnvironment({ asset: a }); await viewer.readEnvironments(); } } catch (x) { failed = (x as Error).message; } }
  async function choose(event: Event & { currentTarget: HTMLSelectElement }) {
    const v = event.currentTarget.value;
    event.currentTarget.value = e?.asset.id ?? '';
    failed = '';
    if (v === 'pick') return pick();
    if (!v) { viewer.setEnvironment(null); return; }
    try { failed = (await viewer.useRecentEnvironment(v, list.find((x) => x.id === v)!.name)) ?? ''; } catch (x) { failed = (x as Error).message; }
  }
</script>

<strong>Environment</strong>
<select aria-label="HDRI environment" value={e?.asset.id ?? ''} onchange={choose}>
  <option value="">Without environment</option>
  {#if list.length}<optgroup label="Your environments">{#each list as x (x.id)}<option value={x.id}>{x.name}</option>{/each}</optgroup>{/if}
  <option value="pick">HDRI from a file (.hdr)…</option>
</select>
{#if e}
  <label class="check"><input type="checkbox" checked={e.background} onchange={(x) => viewer.setEnvironment({ background: x.currentTarget.checked })} /> Show it behind the model</label>
  <label>Turn <input type="range" min="0" max="1" step="0.005" value={e.turn} oninput={(x) => viewer.setEnvironment({ turn: x.currentTarget.valueAsNumber })} /></label>
  <label>Light <input type="range" min="0" max="4" step="0.02" value={e.power} oninput={(x) => viewer.setEnvironment({ power: x.currentTarget.valueAsNumber })} /></label>
{/if}
<p>Cube textures read it as reflections, blurrier in each mip level, and those called Irradiance, Diffuse or Ambient as the light that arrives. You can also choose it in any texture.</p>
{#if failed}<p class="bad" role="alert">{failed}</p>{/if}

<style>
  strong { font-weight: 600; } select { width: 100%; } p { margin: 0; color: var(--muted); font-size: 12px; } .bad { color: var(--error); }
  label { display: grid; grid-template-columns: 44px 1fr; align-items: center; gap: 8px; } .check { display: flex; gap: 6px; }
</style>
