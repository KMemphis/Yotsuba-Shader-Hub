<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { EditorState } from '@codemirror/state';
  import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from '@codemirror/view';
  import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
  import { StreamLanguage, syntaxHighlighting, HighlightStyle, bracketMatching, indentOnInput } from '@codemirror/language';
  import { csharp } from '@codemirror/legacy-modes/mode/clike';
  import { tags as t } from '@lezer/highlight';
  import { compileShader, compileProgress, type CompileProgress } from './api';
  import ProgressBar from './ProgressBar.svelte';
  import LogView from './LogView.svelte';
  import { ShaderRenderer, type Declared } from './webgpu';
  import { emptySettings, parseHints, type Settings } from './uniforms';
  import Inspector from './Inspector.svelte';

  type Shader = { id: string; title: string; style: string; label: string; code: string };
  let { shader, back }: { shader: Shader; back: () => void } = $props();

  const es = false; // the Hub UI is English only
  const T = {
    back: es ? 'Shaders' : 'Shaders', reset: es ? 'Restaurar' : 'Reset',
    compiling: es ? 'Compilando…' : 'Compiling…', running: es ? 'En ejecución' : 'Running', error: es ? 'Error' : 'Error',
    downloading: 'Downloading NuGet packages', first: 'This happens once. The shader starts as soon as the download finishes.',
  };

  // The gallery remounts this view for each shader ({#key}), so the first values are the ones that matter.
  const key = untrack(() => `lab.code.${shader.id}`);
  const saved = (() => { try { return localStorage.getItem(key); } catch { return null; } })();
  const settingsKey = untrack(() => `lab.settings.${shader.id}`);
  const stored = (): Settings => {
    try { return { ...emptySettings(), ...JSON.parse(localStorage.getItem(settingsKey) ?? '{}') }; } catch { return emptySettings(); }
  };
  let settings = $state<Settings>(stored());
  let declared = $state<Declared | null>(null);
  let hints = $state(untrack(() => parseHints(saved ?? shader.code)));
  let clock = $state({ time: 0, speed: 1, paused: false });
  let current = $state<Record<string, number[]>>({});

  let host: HTMLElement;
  let canvas: HTMLCanvasElement;
  let view: EditorView;
  let renderer: ShaderRenderer | null = null;
  let status = $state<'compiling' | 'ok' | 'error'>('compiling');
  let log = $state('');
  let gpuProblem = $state<string | null>(null);
  let download = $state<CompileProgress | null>(null);
  let timer: ReturnType<typeof setTimeout>;
  let dirty = false, busy = false;

  // While a compile runs, asks the Hub whether it is downloading packages, to show how far along it is.
  function watchProgress() {
    let on = true;
    const tick = async () => {
      const p = await compileProgress().catch(() => null);
      if (!on) return;
      if (p?.phase === 'download') download = p;
      else if (p?.phase === 'compile') download = null;
      setTimeout(tick, 300);
    };
    void tick();
    return () => { on = false; download = null; };
  }

  const highlight = HighlightStyle.define([
    { tag: [t.keyword, t.modifier, t.controlKeyword], color: 'light-dark(#a626a4, #c678dd)' },
    { tag: [t.typeName, t.className, t.namespace], color: 'light-dark(#986801, #e5c07b)' },
    { tag: [t.string, t.character], color: 'light-dark(#50a14f, #98c379)' },
    { tag: [t.number, t.bool, t.atom], color: 'light-dark(#b76b01, #d19a66)' },
    { tag: [t.lineComment, t.blockComment], color: 'light-dark(#8e8e93, #7f848e)', fontStyle: 'italic' },
    { tag: [t.function(t.variableName), t.propertyName], color: 'light-dark(#4078f2, #61afef)' },
    { tag: t.meta, color: 'light-dark(#0184bc, #56b6c2)' },
  ]);

  const theme = EditorView.theme({
    '&': { height: '100%', fontSize: '13px', background: 'transparent', color: 'var(--text)' },
    '.cm-scroller': { fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace", lineHeight: '1.55' },
    '.cm-gutters': { background: 'transparent', border: 'none', color: 'var(--muted)' },
    '.cm-activeLine, .cm-activeLineGutter': { background: 'color-mix(in srgb, var(--text) 5%, transparent)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-cursor': { borderLeftColor: 'var(--accent)' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { background: 'color-mix(in srgb, var(--accent) 30%, transparent) !important' },
  });

  function schedule(delay = 650) {
    clearTimeout(timer);
    timer = setTimeout(pump, delay);
  }

  // One compile at a time; edits made meanwhile are compiled right after, with the latest text only.
  async function pump() {
    dirty = true;
    if (busy) return;
    busy = true;
    try {
      while (dirty) {
        dirty = false;
        const code = view.state.doc.toString();
        try { localStorage.setItem(key, code); } catch { /* not persisted */ }
        status = 'compiling';
        log = '';
        const stopWatching = watchProgress();
        try {
          const r = await compileShader(code);
          if (!r.ok || !r.wgsl) { status = 'error'; log = r.log; continue; }
          if (!renderer) { status = 'error'; log = gpuProblem ?? ''; continue; }
          renderer.settings = $state.snapshot(settings);
          const problem = await renderer.setShader(r.wgsl);
          if (!problem) { declared = renderer.declared; hints = parseHints(code); }
          status = problem ? 'error' : 'ok';
          log = problem ?? '';
        } catch (e) {
          status = 'error'; log = (e as Error).message;
        } finally { stopWatching(); }
      }
    } finally { busy = false; }
  }

  // The renderer reads plain objects: it gets a copy on every change, and the copy is what is remembered.
  function apply() {
    const copy = $state.snapshot(settings);
    if (renderer) renderer.settings = copy;
    try { localStorage.setItem(settingsKey, JSON.stringify(copy)); }
    catch {
      // A large image of the person's own may not fit: keep everything else.
      const images = Object.fromEntries(Object.entries(copy.images).filter(([, i]) => i.id !== 'file'));
      try { localStorage.setItem(settingsKey, JSON.stringify({ ...copy, images })); } catch { /* not persisted */ }
    }
  }
  async function rebind() {
    apply();
    const problem = await renderer?.rebind();
    if (problem) { log = problem; status = 'error'; }
  }
  function transport(change: Partial<typeof clock>) {
    if (!renderer) return;
    Object.assign(renderer, change);
    Object.assign(clock, change);
  }

  function reset() {
    try { localStorage.removeItem(key); localStorage.removeItem(settingsKey); } catch { /* nothing to remove */ }
    settings = emptySettings();
    apply();
    void renderer?.rebind();
    transport({ time: 0, speed: 1, paused: false });
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: shader.code } });
    renderer?.restart();
  }

  onMount(() => {
    view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: saved ?? shader.code,
        extensions: [
          lineNumbers(), highlightActiveLine(), drawSelection(), history(), indentOnInput(), bracketMatching(),
          StreamLanguage.define(csharp), syntaxHighlighting(highlight), theme,
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          EditorView.updateListener.of((u) => { if (u.docChanged) schedule(); }),
        ],
      }),
    });
    (async () => {
      const r = await ShaderRenderer.create(canvas);
      if (typeof r === 'string') gpuProblem = r; else renderer = r;
      pump();
    })();
    // The panel shows the clock and the automatic values a few times a second; the preview itself runs every frame.
    const refresh = setInterval(() => {
      if (!renderer) return;
      clock.time = renderer.time;
      current = Object.fromEntries(renderer.current);
    }, 100);
    return () => { clearInterval(refresh); clearTimeout(timer); view.destroy(); renderer?.destroy(); };
  });
</script>

<div class="lab">
  <header>
    <button class="link" onclick={back}>‹ {T.back}</button>
    <h2>{shader.title}</h2>
    <span class="chip">{shader.label}</span>
    <span class="grow"></span>
    <button class="ghost" onclick={reset}>{T.reset}</button>
    <span class="state" class:ok={status === 'ok'} class:bad={status === 'error'}>
      {status === 'compiling' ? (download ? 'Downloading…' : T.compiling) : status === 'ok' ? T.running : T.error}
    </span>
  </header>

  <div class="body">
    <div class="editor" bind:this={host}></div>
    <div class="side">
      <div class="stage">
        <canvas bind:this={canvas}></canvas>
        {#if gpuProblem}<p class="over">{gpuProblem}</p>{/if}
        {#if download}
          <div class="download">
            <div class="box">
              <ProgressBar percent={download.percent} label={T.downloading} />
              <LogView lines={download.log} height="130px" />
              <p>{T.first}</p>
            </div>
          </div>
        {/if}
      </div>
      {#if log}<pre class="log">{log}</pre>{/if}
      <div class="controls">
        {#if declared}
          <Inspector {declared} {hints} {settings} {clock} {current} onchange={apply} onbind={rebind} ontransport={transport} />
        {/if}
      </div>
    </div>
  </div>
</div>

<style>
  .lab { display: flex; flex-direction: column; min-height: 0; padding-top: 34px; }
  header { display: flex; align-items: center; gap: 12px; padding: 0 20px 12px; }
  h2 { margin: 0; font-size: 18px; }
  .grow { flex: 1; }
  .chip { font-size: 11.5px; padding: 2px 9px; border-radius: 99px; background: color-mix(in srgb, var(--accent) 18%, transparent); color: var(--accent); }
  .link { background: none; border: 0; color: var(--accent); cursor: pointer; font: inherit; font-size: 14px; padding: 0; }
  .ghost { padding: 5px 13px; border-radius: 99px; border: 0; background: color-mix(in srgb, var(--text) 8%, transparent); color: var(--text); font: inherit; font-size: 12.5px; cursor: pointer; }
  .state { font-size: 12.5px; color: var(--muted); min-width: 92px; text-align: right; }
  .state.ok { color: #30d158; } .state.bad { color: #ff453a; }
  .body { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); border-top: 1px solid var(--line); }
  .editor { min-height: 0; overflow: hidden; border-right: 1px solid var(--line); padding: 8px 0; }
  .editor :global(.cm-editor) { height: 100%; }
  .side { display: flex; flex-direction: column; min-height: 0; min-width: 0; }
  .stage { position: relative; flex: 1 1 55%; min-height: 200px; background: #000; }
  .controls { flex: 1 1 45%; min-height: 0; overflow: auto; border-top: 1px solid var(--line); }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
  .over { position: absolute; inset: 0; margin: 0; display: grid; place-items: center; padding: 24px; text-align: center; color: #fff; font-size: 14px; }
  .download { position: absolute; inset: 0; display: grid; place-items: center; padding: 20px; background: var(--bg); }
  .download .box { width: min(440px, 100%); display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .download p { margin: 0; font-size: 12.5px; color: var(--muted); }
  .log { margin: 0; flex: none; max-height: 24%; overflow: auto; padding: 12px 16px; border-top: 1px solid var(--line); font: 12px/1.5 ui-monospace, 'SF Mono', Menlo, monospace; color: #ff453a; white-space: pre-wrap; background: color-mix(in srgb, #ff453a 7%, transparent); }
</style>
