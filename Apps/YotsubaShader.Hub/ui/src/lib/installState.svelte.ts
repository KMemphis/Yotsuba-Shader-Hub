// The one installation that can run at a time. It lives outside the screens, so changing tabs never loses it.
import { startInstall, watchInstall, getInstallStatus, type InstallEvent } from './api';
import { refreshSetup } from './setupState.svelte';
import { refresh as refreshUpdates } from './updateState.svelte';

/** Which screen started it: the first setup and Update/Repair lock the navigation; plugins run behind a modal. */
export type Kind = 'wizard' | 'maintain' | 'plugins';
export type Line = { step: string | null; text: string; key?: string; pct?: number; detail?: string };

export const install = $state<{
  kind: Kind | null; repair: boolean; running: boolean; result: 'ok' | 'failed' | null;
  steps: string[]; status: Record<string, 'running' | 'ok' | 'fail'>; log: Line[]; percent: number;
}>({ kind: null, repair: false, running: false, result: null, steps: [], status: {}, log: [], percent: 0 });

export const mainInstallRunning = () => install.running && install.kind !== 'plugins';

const KEY = 'ys-install-kind';
const TYPICAL_MB = 100;
let stepStarted = 0;
let timer: ReturnType<typeof setInterval> | undefined;

// Finished steps plus how far the current one is. Plugin downloads report percentages; `dotnet tool` reports none, so
// a step without them advances with time and never past 90 % of its share until it really ends.
function progress() {
  if (!install.steps.length) return;
  const done = install.steps.filter((s) => install.status[s] === 'ok').length;
  const current = install.steps.find((s) => install.status[s] === 'running');
  let part = 0;
  if (current) {
    const waiting = 1 - Math.exp(-(Date.now() - stepStarted) / 20000);
    // Files are weighed by size, so a small first one does not fill the bar before the big one starts. The CLI only
    // names each file when it reaches it: until then, a plugin is assumed to need about TYPICAL_MB.
    let got = 0, total = 0;
    for (const l of install.log) {
      if (l.step !== current || l.pct === undefined) continue;
      const size = +(l.detail?.match(/(?:of )?([\d.]+) MB(?!.* of )/)?.[1] ?? 0);
      total += size; got += (size * l.pct) / 100;
    }
    part = total ? Math.max((got / Math.max(total, TYPICAL_MB)) * 0.95, 0.2 * waiting) : 0.9 * waiting;
  }
  install.percent = Math.max(install.percent, Math.floor(((done + part) / install.steps.length) * 100));
}

// The CLI prints a line every 10% of every download. Fold them into one updating row per file.
function addLog(step: string | null, text: string) {
  const m = text.match(/^\s+(.+?):\s+(\d+)\s?% \((.*)\)$/);
  if (!m) { install.log.push({ step, text }); return; }
  const [, key, pct, detail] = m;
  const line: Line = { step, text: key, key, pct: +pct, detail };
  const at = install.log.findIndex((l) => l.key === key);
  if (at >= 0) { install.log[at] = line; return; }
  const header = install.log.findIndex((l) => l.text.startsWith(`Downloading ${key} (`));
  if (header >= 0) install.log.splice(header, 1);
  install.log.push(line);
}

function onEvent(e: InstallEvent) {
  if (e.type === 'plan' && e.message) install.steps = e.message.split(',');
  else if (e.type === 'step-start' && e.step) { install.status[e.step] = 'running'; stepStarted = Date.now(); }
  else if (e.type === 'step-done' && e.step) install.status[e.step] = 'ok';
  else if (e.type === 'step-fail') {
    if (e.step) install.status[e.step] = 'fail';
    if (e.message) install.log.push({ step: e.step, text: e.message });
  } else if (e.type === 'log' && e.message) addLog(e.step, e.message);
  progress();
  if (e.type === 'done') {
    clearInterval(timer);
    install.result = e.message === 'ok' ? 'ok' : 'failed';
    if (install.result === 'ok') install.percent = 100;
    install.running = false;
    // Everything that shows a version reads it again, so nothing needs a restart.
    void refreshSetup();
    void refreshUpdates();
  }
}

function follow(kind: Kind, repair: boolean) {
  Object.assign(install, { kind, repair, running: true, result: null, steps: [], status: {}, log: [], percent: 0 });
  try { sessionStorage.setItem(KEY, kind); } catch { /* not persisted */ }
  clearInterval(timer);
  timer = setInterval(progress, 500);
  watchInstall(onEvent);
}

/** Starts an installation. Returns why it could not start, or null. */
export async function start(kind: Kind, ids: string[], home: string, repair = false): Promise<string | null> {
  if (install.running) return 'An installation is already running.';
  install.running = true; // taken before the request, so a double click cannot start two
  const error = await startInstall(ids, home, repair).catch((e) => (e as Error).message);
  if (error) { install.running = false; return error; }
  follow(kind, repair);
  return null;
}

/** Forgets a finished installation once its result has been read. */
export function clearInstall() {
  if (!install.running) Object.assign(install, { kind: null, result: null, steps: [], status: {}, log: [], percent: 0 });
}

/** Picks up an installation that was still running when the page was loaded. */
export async function reattach() {
  if (install.running || !(await getInstallStatus().catch(() => false))) return;
  let kind: string | null = null;
  try { kind = sessionStorage.getItem(KEY); } catch { /* not persisted */ }
  follow(kind === 'wizard' || kind === 'maintain' ? kind : 'plugins', false);
}
