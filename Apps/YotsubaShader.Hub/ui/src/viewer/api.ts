import type { AssetRef, StageInfo } from './resolve';
import type { Hint } from './values';

const token = new URLSearchParams(location.search).get('t') ?? '';
const url = (path: string) => `/api/viewer${path}${path.includes('?') ? '&' : '?'}t=${token}`;

export type ShaderInfo = { id: string; file: string; path: string; class: string; name: string; style?: string; stages: string[]; line: number };
/** `problem` says why the project itself could not load; its shaders are then compiled with the files of their folder. */
export type ProjectInfo = { path: string; name: string; loading: boolean; problem?: string; thumbs: Record<string, number>; shaders: ShaderInfo[] };
export type RecentProject = { path: string; name: string; opened: string; shaders: number; exists: boolean };
export type Problem = { message: string; id?: string; path?: string; line: number; column: number };
export type CompileResult = { ok: boolean; class: string; hash?: string; wgsl?: string; stages: StageInfo[]; hints: Record<string, Hint>; problems: Problem[]; note?: string; files: string[]; ms: number };
export type ServiceEvent = { type: 'index' } | { type: 'changed'; paths: string[] } | { type: 'asset'; id: string };

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(url(path), init);
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `The Hub answered ${r.status}.`);
  return r;
}
const post = (path: string, body: unknown = {}) => call(path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });

export const getProjects = async (): Promise<{ open?: string; projects: RecentProject[] }> => (await call('/projects')).json();
export const openProject = async (path: string): Promise<ProjectInfo> => (await post('/projects/open', { path })).json();
export const forgetProject = (path: string) => call(`/projects?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
export const restorePackages = async (): Promise<string | null> => (await (await post('/restore')).json()).error ?? null;
/** The system's file dialog. Null when the person cancels. */
export async function pickProject(): Promise<string | null> { const r = await post('/pick', { kind: 'project' }); return r.status === 204 ? null : (await r.json()).path; }
export async function pickFile(kind: 'image' | 'model' | 'environment' | 'music'): Promise<AssetRef | null> { const r = await post('/pick', { kind }); return r.status === 204 ? null : r.json(); }

export const getIndex = async (): Promise<ProjectInfo> => (await call('/index')).json();
export const compile = async (id: string): Promise<CompileResult> => (await post('/compile', { id })).json();
export const getState = async (): Promise<Record<string, unknown>> => (await call('/state')).json();
export const putState = (project: string, state: unknown) => call(`/state?project=${encodeURIComponent(project)}`, { method: 'PUT', body: JSON.stringify(state) });
export const asset = async (a: AssetRef) => (await call(`/asset/${a.id}`)).blob();
export const model = async (a: AssetRef) => (await call(`/model/${a.id}`)).arrayBuffer();
/** The models used before in any project, newest first. */
export type RecentModel = { id: string; name: string; folder: string };
export const getModels = async (): Promise<RecentModel[]> => (await call('/models')).json();
/** Null when its file is gone; the Hub then takes it out of the list. */
async function used(path: string): Promise<AssetRef | null> {
  const r = await fetch(url(path), { method: 'POST' });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `The Hub answered ${r.status}.`);
  return r.json();
}
export const recentModel = (id: string) => used(`/models/${id}`);
export const getEnvironments = async (): Promise<RecentModel[]> => (await call('/environments')).json();
export const recentEnvironment = (id: string) => used(`/environments/${id}`);

/** Where things are exported. `choose` is false when the Hub has no window to ask for another folder. */
export type Folders = { media: string; shaders: string; choose: boolean };
export const getFolders = async (): Promise<Folders> => (await call('/exports')).json();
export async function chooseFolder(kind: 'media' | 'shaders'): Promise<string | null> { const r = await post('/exports/folder', { kind }); return r.status === 204 ? null : (await r.json()).folder; }
export const saveMedia = async (name: string, data: Blob): Promise<{ path: string; name: string }> => (await call(`/exports/media?name=${encodeURIComponent(name)}`, { method: 'POST', body: data })).json();
export const reveal = (path: string) => post('/exports/reveal', { path });
export const getEngines = async (): Promise<Record<string, boolean>> => (await call('/engines')).json();
export const exportShader = async (request: unknown): Promise<{ folder: string; files: string[]; skipped: string[]; path: string }> => (await post('/engines', request)).json();
export const getEditors = async (): Promise<{ editors: { id: string; name: string }[]; chosen?: string }> => (await call('/editors')).json();
export const openInEditor = (path: string, line: number, editor?: string) => post('/editors/open', { path, line, editor });
/** False when there is no window of the Hub, and the browser has to do it. */
export const fullScreen = async (on: boolean): Promise<boolean> => (await (await post('/fullscreen', { on })).json()).done;

export const animation = async (id: string, index: number) => (await call(`/model/${id}/animation/${index}`)).arrayBuffer();
export const modelImage = async (id: string, index: number) => (await call(`/model/${id}/image/${index}`)).blob();
export const assetUrl = (id: string) => url(`/asset/${id}`);
export const upload = async (file: File): Promise<AssetRef> => (await call(`/upload?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file })).json();
export const thumbUrl = (id: string, version: number) => url(`/thumb?id=${encodeURIComponent(id)}&v=${version}`);
export const putThumb = (id: string, image: Blob) => call(`/thumb?id=${encodeURIComponent(id)}`, { method: 'PUT', body: image });

export function listen(on: (e: ServiceEvent) => void, connected: () => void) {
  const source = new EventSource(url('/events'));
  source.onmessage = (e) => on(JSON.parse(e.data));
  source.onopen = connected;
}

export async function sha16(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}
