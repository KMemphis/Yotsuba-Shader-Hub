<script lang="ts">
  import { updatesApi } from './api';
  import { ago, shortDate } from './format';
  import { onMount } from 'svelte';
  import { updates, checkNow, refresh } from './updateState.svelte';
  import { setup, refreshSetup, outdatedPlugins } from './setupState.svelte';
  import Notes from './Notes.svelte';

  let { go }: { go: (view: 'install') => void } = $props();

  // The installed compiler can change in the Install tab, so re-read it every time this page opens.
  onMount(refresh);

  const s = $derived(updates.status);
  let error = $state<string | null>(null);
  let applying = $state(false);
  let downloading = $state(false);
  let saved = $state<string | null>(null);
  let modal = $state(false);
  let modalError = $state<string | null>(null);

  const latest = $derived(s?.releases.find((r) => r.version === s?.latestVersion));
  const stalePlugins = $derived(outdatedPlugins().length);
  const open = (url: string) => updatesApi.open(url).catch((e) => (error = (e as Error).message));

  // Looks in the newest release for the installer of this system and architecture, saves it to Downloads and opens it.
  async function download() {
    downloading = true; error = null; saved = null;
    try { saved = (await updatesApi.download()).path; }
    catch (e) { error = (e as Error).message; }
    finally { downloading = false; }
  }

  // Opens the confirmation modal with the current state of this computer before replacing the Hub.
  function openApply() {
    modalError = null; applying = false; modal = true;
    void refreshSetup();
  }

  async function apply() {
    applying = true; modalError = null;
    try { await updatesApi.apply(); } // on success the app restarts and this modal goes away
    catch (e) { modalError = (e as Error).message; applying = false; }
  }
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape' && modal && !applying) modal = false; }} />

<div class="page">
  <header>
    <h1>What's new</h1>
    <div class="check">
      {#if s?.checkedAt}<span>Checked {ago(s.checkedAt)}</span>{/if}
      <button class="ghost" disabled={updates.checking} onclick={checkNow}>{updates.checking ? 'Checking…' : 'Check now'}</button>
    </div>
  </header>

  {#if s?.error}<p class="warn">{s.error} Showing the last known releases.</p>{/if}
  {#if updates.error || error}<p class="warn">{updates.error ?? error}</p>{/if}

  {#if s}
    <div class="cards">
      <section class="card">
        <span class="label">Hub</span>
        <strong>{s.hubVersion}</strong>
        {#if s.hubUpdateAvailable && latest}
          <span class="avail">{s.latestVersion} is available</span>
          <div class="row">
            {#if s.canSelfUpdate}
              <button class="primary" onclick={openApply}>Update and restart</button>
            {:else}
              <button class="primary" disabled={downloading} onclick={download}>{downloading ? 'Downloading…' : `Download ${s.latestVersion}`}</button>
              <button class="ghost" onclick={() => open(latest.url)}>Release page</button>
            {/if}
          </div>
          {#if saved}<small class="saved">Saved to {saved} and opened. Close the Hub and run it to update.</small>{/if}
        {:else}<span class="ok">Up to date</span>{/if}
      </section>

      <section class="card">
        <span class="label">Compiler</span>
        <strong>{s.compilerVersion ?? 'Not installed'}</strong>
        {#if !s.compilerVersion}
          <span class="avail">Install it from Setup</span>
          <div class="row"><button class="primary" onclick={() => go('install')}>Open Setup</button></div>
        {:else if s.compilerUpdateAvailable}
          <span class="avail">{s.compilerLatestVersion} is available</span>
          <div class="row"><button class="primary" onclick={() => go('install')}>Update in Setup</button></div>
        {:else}<span class="ok">Up to date</span>{/if}
      </section>
    </div>

    <h2>Releases</h2>
    {#each s.releases as r (r.tag)}
      <article>
        <div class="head">
          <h3>{r.version}</h3>
          {#if r.version === s.latestVersion}<span class="badge">Latest</span>{/if}
          {#if r.version === s.hubVersion}<span class="badge muted">Installed</span>{/if}
          {#if r.prerelease}<span class="badge muted">Pre-release</span>{/if}
          <time>{shortDate(r.publishedAt)}</time>
          <button class="link" onclick={() => open(r.url)}>View on GitHub</button>
        </div>
        {#if r.notes.trim()}<Notes md={r.notes} />{:else}<p class="none">No release notes.</p>{/if}
      </article>
    {:else}
      <p class="none">No releases found yet.</p>
    {/each}
  {:else}
    <p class="none">Loading…</p>
  {/if}
</div>

{#if modal && s}
  <div class="overlay">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="update-title">
      <h2 id="update-title">Update Yotsuba Shader Hub</h2>
      <p class="modal-lead">The Hub will download version {s.latestVersion} and restart to finish the update. This is what is installed now:</p>
      <div class="state">
        <div class="state-row">
          <span>Hub</span>
          <b>{s.hubVersion} → {s.latestVersion}</b>
        </div>
        <div class="state-row">
          <span>Compiler</span>
          <b>
            {s.compilerVersion ?? 'Not installed'}
            {#if s.compilerVersion && s.compilerUpdateAvailable} · {s.compilerLatestVersion} available in Setup{/if}
          </b>
        </div>
        <div class="state-row">
          <span>Plugins</span>
          <b>
            {#if !setup.loaded}Loading…
            {:else if setup.plugins.length === 0}None installed
            {:else}{setup.plugins.length} installed{stalePlugins > 0 ? ` · ${stalePlugins} out of date` : ' · up to date'}{/if}
          </b>
        </div>
      </div>
      {#if modalError}<p class="warn">{modalError}</p>{/if}
      {#if applying}<p class="progress"><i class="spinner"></i>Downloading and applying the update… The Hub will restart when it is ready.</p>{/if}
      <div class="actions">
        <button class="ghost" disabled={applying} onclick={() => (modal = false)}>Cancel</button>
        <button class="primary" disabled={applying} onclick={apply}>{applying ? 'Updating…' : 'Update and restart'}</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .page { height: 100%; overflow: auto; padding: 48px 56px; }
  header { display: flex; justify-content: space-between; align-items: baseline; max-width: 760px; }
  h1 { font-size: 34px; letter-spacing: -.02em; margin: 0 0 22px; }
  h2 { font-size: 20px; margin: 34px 0 6px; max-width: 760px; }
  .check { display: flex; gap: 12px; align-items: center; font-size: 12.5px; color: var(--muted); }
  .cards { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; max-width: 760px; }
  .card { display: grid; gap: 4px; padding: 18px 20px; border: 1px solid var(--line); border-radius: var(--radius); align-content: start; }
  .label { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  .card strong { font-size: 26px; letter-spacing: -.01em; }
  .ok { color: #30d158; font-size: 13.5px; } .avail { color: var(--accent); font-size: 13.5px; }
  .row { margin-top: 10px; }
  .warn { max-width: 760px; font-size: 14px; padding: 11px 14px; border-radius: 10px; background: color-mix(in srgb, #ff9f0a 14%, transparent); }
  article { max-width: 760px; padding: 20px 0; border-bottom: 1px solid var(--line); }
  .head { display: flex; gap: 10px; align-items: center; margin-bottom: 8px; }
  .head h3 { margin: 0; font-size: 18px; }
  .head time { font-size: 12.5px; color: var(--muted); margin-left: auto; }
  .badge { font-size: 11px; padding: 2px 9px; border-radius: 99px; background: var(--accent); color: #fff; }
  .badge.muted { background: color-mix(in srgb, var(--text) 10%, transparent); color: var(--text); }
  .link { background: none; border: 0; color: var(--accent); font-size: 12.5px; cursor: pointer; padding: 0; }
  .none { color: var(--muted); font-size: 14px; }
  .primary, .ghost { padding: 8px 18px; border-radius: 99px; border: 0; font-size: 13.5px; cursor: pointer; font: inherit; font-size: 13.5px; }
  .primary { background: var(--accent); color: #fff; } .ghost { background: color-mix(in srgb, var(--text) 8%, transparent); color: var(--text); }
  button:disabled { opacity: .4; cursor: default; }
  .saved { display: block; margin-top: 10px; font-size: 12.5px; color: var(--muted, #8e8e93); overflow-wrap: anywhere; }

  .overlay { position: fixed; inset: 0; z-index: 50; display: grid; place-items: center; padding: 24px; background: rgba(0, 0, 0, .42); }
  .modal { width: min(460px, 100%); display: grid; gap: 14px; padding: 24px; border-radius: 18px; background: var(--bg); color: var(--text); box-shadow: 0 30px 80px -20px rgba(0, 0, 0, .55); }
  .modal h2 { margin: 0; max-width: none; font-size: 20px; }
  .modal-lead { margin: 0; font-size: 14px; line-height: 1.5; color: var(--muted); }
  .state { display: grid; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
  .state-row { display: flex; justify-content: space-between; gap: 14px; padding: 10px 14px; border-bottom: 1px solid var(--line); font-size: 13.5px; }
  .state-row:last-child { border-bottom: 0; }
  .state-row span { color: var(--muted); flex: none; }
  .state-row b { font-weight: 600; text-align: right; }
  .modal .warn { margin: 0; }
  .progress { display: flex; align-items: center; gap: 10px; margin: 0; font-size: 13.5px; color: var(--muted); }
  .spinner { width: 14px; height: 14px; flex: none; border: 2px solid var(--line); border-top-color: var(--accent); border-radius: 50%; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .actions { display: flex; justify-content: flex-end; gap: 10px; }
</style>
