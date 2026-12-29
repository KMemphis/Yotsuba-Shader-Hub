<script lang="ts">
  import Wizard from './lib/Wizard.svelte';
  import Forum from './lib/Forum.svelte';
  import Updates from './lib/Updates.svelte';
  import Home from './lib/Home.svelte';
  import ShaderLab from './lib/ShaderLab.svelte';
  import Plugins from './lib/Plugins.svelte';
  import ShaderViewer from './viewer/ShaderViewer.svelte';
  import Mcp from './lib/Mcp.svelte';
  import Maintain from './lib/Maintain.svelte';
  import Modals from './lib/Modals.svelte';
  import { install, mainInstallRunning, reattach } from './lib/installState.svelte';
  import { onMount } from 'svelte';
  import { setup, refreshSetup, isInstalled, needsUpdate } from './lib/setupState.svelte';
  import { updates, refresh, dismiss, bannerVisible } from './lib/updateState.svelte';
  type View = 'home' | 'viewer' | 'docs' | 'plugins' | 'mcp' | 'forum' | 'news' | 'install';

  const q = new URLSearchParams(location.search);
  const docsPort = q.get('docs');

  const items: { id: View; label: string }[] = [
    { id: 'home', label: 'Home' },
    { id: 'viewer', label: 'Shader Viewer' },
    { id: 'docs', label: 'Documentation' },
    { id: 'plugins', label: 'Plugins' },
    { id: 'mcp', label: 'MCP' },
    { id: 'forum', label: 'Forum' },
    { id: 'news', label: "What's new" },
  ];

  // One entry for the compiler's life cycle: Install the first time, then Update when something is newer, otherwise Repair.
  // While one of them runs the label stays put, even though the versions underneath are changing.
  const locked = $derived(mainInstallRunning());
  const setupLabel = $derived(
    install.kind === 'wizard' ? 'Install'
    : install.kind === 'maintain' && install.running ? (install.repair ? 'Repair' : 'Update')
    : !isInstalled() ? 'Install' : needsUpdate() ? 'Update' : 'Repair',
  );
  // The first setup stays on screen until its result is read, although the compiler is already installed by then.
  const wizard = $derived(install.kind === 'wizard' || (install.kind !== 'maintain' && !isInstalled()));

  let view = $state<View>('home');
  // The Shader Viewer can take the whole window.
  let wide = $state(false);

  // Opening a shader from Home shows the Hub's own editor and WebGPU preview in place of the gallery.
  type Open = { id: string; title: string; style: string; label: string; code: string };
  let lab = $state<Open | null>(null);
  function go(v: View) { lab = null; view = v; }

  // The Hub checks GitHub on its own every few hours; the UI just re-reads that answer.
  onMount(() => {
    // First run: without the compiler nothing in the Hub can build a shader, so start at the installer.
    Promise.all([refreshSetup(), reattach()]).then(() => {
      if (mainInstallRunning() || (setup.loaded && !isInstalled() && view === 'home' && !lab)) view = 'install';
    });
    refresh();
    const t = setInterval(refresh, 10 * 60 * 1000);
    // The compiler may have been updated from a terminal while the Hub was in the background.
    const onFocus = () => { if (!install.running) { void refreshSetup(); void refresh(); } };
    addEventListener('focus', onFocus);
    return () => { clearInterval(t); removeEventListener('focus', onFocus); };
  });
</script>

<div class="shell" class:wide>
  <nav>
    <div class="brand"><img src="/icon.png" alt="" />Yotsuba Shader Hub</div>
    {#each items as it}
      <button class:active={view === it.id} disabled={locked} onclick={() => go(it.id)}>
        {it.label}{#if it.id === 'news' && updates.status?.hubUpdateAvailable}<i class="dot" aria-label="Update available"></i>{/if}
      </button>
    {/each}
    {#if setup.loaded}
      <button class:active={view === 'install'} disabled={locked} onclick={() => go('install')}>
        {setupLabel}{#if setupLabel === 'Update'}<i class="dot" aria-label="Update available"></i>{/if}
      </button>
    {/if}
    {#if locked}<p class="locked">Navigation is paused until the installation finishes.</p>{/if}
  </nav>

  <main>
    {#if bannerVisible() && !locked && view !== 'news' && view !== 'install'}
      <div class="banner">
        <span>Yotsuba Shader Hub {updates.status?.latestVersion} is available.</span>
        <button onclick={() => (view = 'news')}>See what's new</button>
        <button class="x" aria-label="Dismiss" onclick={() => dismiss(updates.status!.latestVersion!)}>✕</button>
      </div>
    {/if}
    {#if view === 'viewer'}
      <ShaderViewer bind:wide />
    {:else if view === 'docs'}
      <iframe title="Docs" src={`http://127.0.0.1:${docsPort}/`}></iframe>
    {:else if view === 'mcp'}
      <Mcp setup={() => (view = 'install')} />
    {:else if view === 'plugins'}
      <Plugins />
    {:else if view === 'news'}
      <Updates go={(v) => (view = v)} />
    {:else if view === 'forum'}
      <Forum />
    {:else if view === 'install'}
      {#if wizard}<Wizard />{:else}<Maintain />{/if}
    {:else}
      {#if lab}
        {#key lab.id}<ShaderLab shader={lab} back={() => (lab = null)} />{/key}
      {:else}
        <Home open={(s) => (lab = s)} />
      {/if}
    {/if}
  </main>
</div>
<Modals />

<style>
  .shell { display: grid; grid-template-columns: 232px 1fr; grid-template-rows: minmax(0, 1fr); height: 100%; }
  .shell.wide { grid-template-columns: 1fr; } .shell.wide nav { display: none; }
  nav {
    display: flex; flex-direction: column; gap: 2px; padding: 44px 12px 12px;
    background: var(--panel); backdrop-filter: blur(30px); border-right: 1px solid var(--line);
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: 15px; padding: 0 12px 18px; }
  .brand img { width: 30px; height: 30px; }
  nav button {
    text-align: left; padding: 8px 12px; border: 0; border-radius: 8px; background: none;
    font-size: 14px; cursor: pointer; transition: background .15s;
  }
  nav button:hover { background: color-mix(in srgb, var(--text) 7%, transparent); }
  nav button.active { background: var(--accent); color: #fff; }
  nav button:disabled { opacity: .35; cursor: default; }
  nav button.active:disabled { opacity: .8; }
  nav button:disabled:not(.active):hover { background: none; }
  .locked { margin: 10px 12px 0; font-size: 12px; line-height: 1.4; color: var(--muted); }
  main { min-width: 0; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
  main > :global(*:not(.banner)) { flex: 1; min-height: 0; }
  iframe { width: 100%; border: 0; display: block; }
  .dot { display: inline-block; width: 7px; height: 7px; margin-left: 8px; border-radius: 50%; background: #ff453a; vertical-align: middle; }
  nav button.active .dot { background: #fff; }
  .banner { flex: none !important; display: flex; align-items: center; gap: 14px; padding: 9px 20px; font-size: 13.5px; background: var(--accent); color: #fff; }
  .banner button { border: 0; background: rgba(255, 255, 255, .22); color: #fff; padding: 4px 12px; border-radius: 99px; cursor: pointer; font-size: 12.5px; }
  .banner .x { margin-left: auto; background: none; padding: 4px 8px; }
</style>
