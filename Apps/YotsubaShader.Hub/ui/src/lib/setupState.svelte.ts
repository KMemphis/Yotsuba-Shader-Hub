import { getState, getInstalledPlugins, type Component, type Env, type InstalledPlugin } from './api';
import { updates } from './updateState.svelte';

// What is installed on this computer, shared by the sidebar (Install / Update / Repair) and the screens behind it.
export const setup = $state<{ loaded: boolean; env: Env | null; components: Component[]; plugins: InstalledPlugin[] }>({
  loaded: false, env: null, components: [], plugins: [],
});

export async function refreshSetup() {
  try {
    const s = await getState();
    setup.env = s.env; setup.components = s.components;
    setup.plugins = await getInstalledPlugins();
    setup.loaded = true;
  } catch { /* the sidebar keeps its last answer */ }
}

const core = (v: string | null | undefined) => v?.split(/[-+]/)[0] ?? null;

export const isInstalled = () => !!setup.env?.cliVersion;
// The compiler only uses a plugin built for its own version; any other version is stale.
export const outdatedPlugins = () =>
  setup.plugins.filter((p) => setup.env?.cliVersion && core(p.version) !== core(setup.env.cliVersion));
export const needsUpdate = () =>
  isInstalled() && (!!updates.status?.compilerUpdateAvailable || outdatedPlugins().length > 0);
