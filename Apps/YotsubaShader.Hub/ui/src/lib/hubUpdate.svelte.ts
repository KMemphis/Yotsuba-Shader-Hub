// Downloading or applying a new Hub. Global for the same reason as installState: it keeps going while the person moves around.
import { updatesApi } from './api';

export const hubUpdate = $state<{
  modal: 'confirm' | 'progress' | null; kind: 'apply' | 'download'; running: boolean;
  percent: number; log: string[]; error: string | null; saved: string | null;
}>({ modal: null, kind: 'apply', running: false, percent: 0, log: [], error: null, saved: null });

export function confirmApply() {
  if (hubUpdate.running) return;
  Object.assign(hubUpdate, { modal: 'confirm', kind: 'apply', error: null, percent: 0, log: [] });
}

export async function run(kind: 'apply' | 'download', version: string) {
  if (hubUpdate.running) return;
  Object.assign(hubUpdate, {
    modal: 'progress', kind, running: true, percent: 0, error: null, saved: null,
    log: [`Downloading Yotsuba Shader Hub ${version}…`],
  });
  let last = 0;
  const timer = setInterval(async () => {
    const p = await updatesApi.progress(kind === 'download').catch(() => null);
    if (p === null || !hubUpdate.running) return;
    hubUpdate.percent = Math.max(hubUpdate.percent, p);
    if (p >= last + 10 || (p === 100 && last < 100)) { last = p; hubUpdate.log.push(`${p}% downloaded`); }
  }, 400);
  try {
    if (kind === 'apply') {
      await updatesApi.apply();
      hubUpdate.percent = 100;
      hubUpdate.log.push('Download complete. Restarting the Hub…'); // the app closes now
    } else {
      hubUpdate.saved = (await updatesApi.download()).path;
      hubUpdate.percent = 100;
      hubUpdate.log.push(`Saved to ${hubUpdate.saved}.`);
      hubUpdate.running = false;
    }
  } catch (e) {
    hubUpdate.error = (e as Error).message;
    hubUpdate.log.push(hubUpdate.error);
    hubUpdate.running = false;
  } finally { clearInterval(timer); }
}
