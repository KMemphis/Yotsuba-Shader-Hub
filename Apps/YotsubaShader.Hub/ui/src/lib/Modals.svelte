<script lang="ts">
  import { install, clearInstall } from './installState.svelte';
  import { hubUpdate, run } from './hubUpdate.svelte';
  import { updates } from './updateState.svelte';
  import { setup, outdatedPlugins } from './setupState.svelte';
  import ProgressBar from './ProgressBar.svelte';
  import LogView from './LogView.svelte';

  const nameOf = (id: string) => (id === 'cli' ? 'Compiler' : setup.components.find((c) => c.id === id)?.name ?? id);
  const current = $derived(install.steps.find((s) => install.status[s] === 'running'));
  const s = $derived(updates.status);
  const stale = $derived(outdatedPlugins().length);
  const plugins = $derived(install.kind === 'plugins');

  function escape(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    if (plugins && !install.running) clearInstall();
    else if (hubUpdate.modal && !hubUpdate.running) hubUpdate.modal = null;
  }
</script>

<svelte:window onkeydown={escape} />

{#if plugins}
  <div class="overlay">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="plugins-title">
      <h2 id="plugins-title">{install.running ? 'Installing plugins' : install.result === 'ok' ? 'Plugins installed' : 'Installation failed'}</h2>
      <ProgressBar percent={install.percent} failed={install.result === 'failed'}
        label={current ? nameOf(current) : install.running ? 'Starting…' : install.result === 'ok' ? 'Done' : 'Stopped'} />
      <ul class="steps">
        {#each install.steps as id}
          <li class={install.status[id] ?? 'pending'}><span class="ico">{install.status[id] === 'ok' ? '✓' : install.status[id] === 'fail' ? '✕' : install.status[id] === 'running' ? '●' : '○'}</span>{nameOf(id)}</li>
        {/each}
      </ul>
      <LogView lines={install.log} />
      <div class="actions">
        <button class="primary" disabled={install.running} onclick={clearInstall}>{install.running ? 'Installing…' : 'Close'}</button>
      </div>
    </div>
  </div>
{:else if hubUpdate.modal === 'confirm' && s}
  <div class="overlay">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="update-title">
      <h2 id="update-title">Update Yotsuba Shader Hub</h2>
      <p class="lead">The Hub will download version {s.latestVersion} and restart to finish the update. This is what is installed now:</p>
      <div class="state">
        <div><span>Hub</span><b>{s.hubVersion} → {s.latestVersion}</b></div>
        <div><span>Compiler</span><b>{s.compilerVersion ?? 'Not installed'}{#if s.compilerVersion && s.compilerUpdateAvailable} · {s.compilerLatestVersion} available in Setup{/if}</b></div>
        <div><span>Plugins</span><b>{!setup.loaded ? 'Loading…' : setup.plugins.length === 0 ? 'None installed' : `${setup.plugins.length} installed${stale > 0 ? ` · ${stale} out of date` : ' · up to date'}`}</b></div>
      </div>
      <div class="actions">
        <button class="ghost" onclick={() => (hubUpdate.modal = null)}>Cancel</button>
        <button class="primary" onclick={() => run('apply', s.latestVersion!)}>Update and restart</button>
      </div>
    </div>
  </div>
{:else if hubUpdate.modal === 'progress'}
  <div class="overlay">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="progress-title">
      <h2 id="progress-title">{hubUpdate.error ? 'The update failed' : hubUpdate.kind === 'apply' ? 'Updating the Hub' : hubUpdate.saved ? 'Installer downloaded' : 'Downloading the installer'}</h2>
      <ProgressBar percent={hubUpdate.percent} failed={!!hubUpdate.error} label={hubUpdate.kind === 'apply' ? 'Update package' : 'Installer'} />
      <LogView lines={hubUpdate.log} height="150px" />
      {#if hubUpdate.saved}<p class="lead">The installer was opened. Close the Hub and run it to update.</p>{/if}
      <div class="actions">
        <button class="primary" disabled={hubUpdate.running} onclick={() => (hubUpdate.modal = null)}>{hubUpdate.running ? 'Downloading…' : 'Close'}</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .overlay { position: fixed; inset: 0; z-index: 50; display: grid; place-items: center; padding: 24px; background: rgba(0, 0, 0, .5); }
  .modal { width: min(520px, 100%); max-height: 100%; overflow: auto; display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; padding: 24px; border-radius: 18px; background: var(--bg); color: var(--text); border: 1px solid var(--line); box-shadow: 0 30px 80px -20px rgba(0, 0, 0, .55); }
  h2 { margin: 0; font-size: 20px; }
  .lead { margin: 0; font-size: 14px; line-height: 1.5; color: var(--muted); }
  .steps { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 13.5px; }
  .ico { display: inline-block; width: 18px; }
  .pending { color: var(--muted); } .running .ico { color: var(--accent); } .ok .ico { color: #30d158; } .fail .ico { color: #ff453a; }
  .state { display: grid; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
  .state div { display: flex; justify-content: space-between; gap: 14px; padding: 10px 14px; border-bottom: 1px solid var(--line); font-size: 13.5px; }
  .state div:last-child { border-bottom: 0; }
  .state span { color: var(--muted); flex: none; }
  .state b { text-align: right; }
  .actions { display: flex; justify-content: flex-end; gap: 10px; }
  button { padding: 8px 18px; border-radius: 99px; border: 0; font: inherit; font-size: 13.5px; cursor: pointer; }
  .primary { background: var(--accent); color: #fff; }
  .ghost { background: color-mix(in srgb, var(--text) 8%, transparent); color: var(--text); }
  button:disabled { opacity: .4; cursor: default; }
</style>
