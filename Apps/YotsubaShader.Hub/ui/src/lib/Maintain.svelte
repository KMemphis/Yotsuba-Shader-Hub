<script lang="ts">
  import { setup, outdatedPlugins, needsUpdate } from './setupState.svelte';
  import { updates } from './updateState.svelte';
  import { install, start } from './installState.svelte';
  import ProgressBar from './ProgressBar.svelte';
  import LogView from './LogView.svelte';

  type Mode = 'update' | 'repair';
  const mode = $derived<Mode>(needsUpdate() ? 'update' : 'repair');

  const mine = $derived(install.kind === 'maintain');
  const running = $derived(mine && install.running);
  const ran = $derived<Mode | null>(mine ? (install.repair ? 'repair' : 'update') : null);
  const result = $derived(mine ? install.result : null);
  let error = $state<string | null>(null);

  const nameOf = (id: string) => (id === 'cli' ? 'Compiler' : setup.components.find((c) => c.id === id)?.name ?? id);
  const current = $derived(install.steps.find((s) => install.status[s] === 'running'));
  const stale = $derived(new Set(outdatedPlugins().map((p) => p.id)));
  const latest = $derived(updates.status?.compilerLatestVersion);
  const compilerOld = $derived(!!updates.status?.compilerUpdateAvailable);
  // Everything that is installed now: the compiler and the plugins that are on disk.
  const ids = $derived(['cli', ...setup.plugins.map((p) => p.id)]);

  async function run() {
    if (!setup.env || install.running) return;
    error = await start('maintain', ids, setup.env.defaultHome, mode === 'repair');
  }
</script>

<div class="page">
  <div class="inner">
    <header>
      <div class="badge" class:red={mode === 'update'}>
        {#if mode === 'update'}
          <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>
        {:else}
          <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.2-.5-.5-2.2z"/></svg>
        {/if}
      </div>
      <div>
        <h1>{result === 'ok' ? (ran === 'update' ? 'Updated' : 'Repaired') : mode === 'update' ? 'Update available' : 'Repair'}</h1>
        <p class="lead">
          {#if result === 'ok'}Everything is installed and ready.
          {:else if mode === 'update'}{compilerOld && stale.size ? 'The compiler and some plugins have' : compilerOld ? 'The compiler has' : stale.size === 1 ? 'One plugin has' : 'Some plugins have'} a newer version. Updating keeps what you have installed and brings it to the latest version.
          {:else}Everything is up to date. If something stopped working, this downloads the compiler and your plugins again.{/if}
        </p>
      </div>
    </header>

    <div class="list">
      <div class="row">
        <span class="name">Compiler</span>
        <span class="ver">{setup.env?.cliVersion ?? '—'}</span>
        {#if compilerOld}<span class="tag red">{latest} available</span>{:else}<span class="tag ok">Up to date</span>{/if}
      </div>
      {#each setup.plugins as p}
        <div class="row">
          <span class="name">{nameOf(p.id)}</span>
          <span class="ver">{p.version ?? '—'}</span>
          {#if stale.has(p.id)}<span class="tag red">Outdated</span>{:else}<span class="tag ok">Up to date</span>{/if}
        </div>
      {/each}
    </div>

    {#if error}<p class="warn">{error}</p>{/if}
    {#if ran}
      <div class="bar-wrap">
        <ProgressBar percent={install.percent} failed={result === 'failed'}
          label={current ? nameOf(current) : running ? 'Starting…' : result === 'ok' ? 'Done' : 'Stopped'} />
      </div>
      <ul class="progress">
        {#each install.steps as id}
          {#if install.status[id]}
            <li class={install.status[id]}><span class="ico">{install.status[id] === 'ok' ? '✓' : install.status[id] === 'fail' ? '✕' : ''}{#if install.status[id] === 'running'}<i class="spin"></i>{/if}</span>{nameOf(id)}</li>
          {/if}
        {/each}
      </ul>
      {#if result === 'failed'}<p class="warn">It did not finish. The failed step is marked above and the log below says why.</p>{/if}
      <div class="bar-wrap"><LogView lines={install.log} /></div>
    {/if}

    <button class="primary" disabled={running || !setup.env?.dotnetPath} onclick={run}>
      {running ? (ran === 'update' ? 'Updating…' : 'Repairing…') : result === 'failed' ? 'Try again' : mode === 'update' ? 'Update now' : 'Repair'}
    </button>
    {#if !setup.env?.dotnetPath}<p class="warn">The .NET SDK was not found. Install it from dotnet.microsoft.com/download first.</p>{/if}
  </div>
</div>

<style>
  .page { overflow: auto; padding: 56px 56px 60px; }
  .inner { max-width: 680px; }
  header { display: flex; gap: 18px; align-items: flex-start; margin-bottom: 26px; }
  .badge { width: 56px; height: 56px; border-radius: 16px; display: grid; place-items: center; flex: none; color: #fff; background: linear-gradient(145deg, #8f6bff, #3fd4c3); }
  .badge.red { background: linear-gradient(145deg, #ff453a, #ff6aa8); box-shadow: 0 10px 26px -10px #ff453a; }
  h1 { font-size: 32px; letter-spacing: -.025em; margin: 0 0 8px; }
  .lead { color: var(--muted, #8e8e93); line-height: 1.5; margin: 0; font-size: 16px; }
  .list { border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; margin-bottom: 22px; }
  .row { display: grid; grid-template-columns: 1fr auto 130px; gap: 14px; align-items: center; padding: 12px 16px; border-bottom: 1px solid var(--line); font-size: 14px; }
  .row:last-child { border-bottom: 0; }
  .name { font-weight: 600; }
  .ver { color: var(--muted, #8e8e93); font: 12.5px ui-monospace, Menlo, monospace; }
  .tag { justify-self: end; font-size: 12px; padding: 2px 10px; border-radius: 99px; }
  .tag.ok { color: #30d158; background: color-mix(in srgb, #30d158 14%, transparent); }
  .tag.red { color: #fff; background: #ff453a; }
  .progress { list-style: none; padding: 0; margin: 0 0 14px; display: grid; gap: 9px; }
  .progress li { font-size: 15px; }
  .ico { display: inline-block; width: 20px; text-align: center; vertical-align: middle; }
  .progress .ok .ico { color: #30d158; }
  .progress .fail .ico { color: #ff453a; }
  .spin { width: 14px; height: 14px; border: 2px solid var(--line); border-top-color: var(--accent); border-radius: 50%; display: block; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .bar-wrap { margin-bottom: 14px; }
  .warn { font-size: 14px; line-height: 1.45; padding: 12px 14px; border-radius: 10px; background: color-mix(in srgb, #ff9f0a 14%, transparent); }
  .primary { border: 0; border-radius: 99px; padding: 10px 26px; font: inherit; font-size: 14px; font-weight: 600; background: var(--accent); color: #fff; cursor: pointer; }
  .primary:disabled { opacity: .45; cursor: default; }
</style>
