using System.IO.Compression;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Threading.Channels;
using YotsubaShader.Extensions;
using YotsubaShader.Hub.Setup;

namespace YotsubaShader.Hub.Viewer;

/// <summary>The project that is open: its shaders, their compiled results, and the watch over its files.</summary>
internal sealed class ViewerSession : IDisposable
{
    private readonly ShaderProject _project;
    private readonly ShaderScanner _scanner;
    private readonly PreviewCompiler _compiler;
    private readonly Action<object> _send;
    private readonly ConcurrentDictionary<string, PreviewResult> _results = new();
    private readonly Channel<string> _changed = Channel.CreateUnbounded<string>();
    private readonly Dictionary<string, FileSystemWatcher> _watchers = new(ShaderScanner.PathComparer);
    private readonly CancellationTokenSource _closed = new();
    // Goes up with every change, so a result that started before a change is not kept as current.
    private int _version;

    public string Path => _project.Path;
    public AssetStore Assets { get; }
    public ShaderEntry[] Shaders => _scanner.All;
    public string? Problem => _project.Problem;
    public bool Loading { get; private set; } = true;

    public ViewerSession(string path, string data, Action<object> send)
    {
        _send = send;
        _project = new ShaderProject(path);
        _scanner = new ShaderScanner(System.IO.Path.GetDirectoryName(path)!);
        _compiler = new PreviewCompiler(_project);
        Assets = new AssetStore(System.IO.Path.Combine(data, "projects", AssetStore.Hash(path)));
        Assets.Changed += id => _send(new { type = "asset", id });
        _scanner.ScanFolder();
        Watch(_scanner.Folder);
        _ = Task.Run(FollowAsync);
        _ = Task.Run(LoadAsync);
    }

    /// <summary>Loads the project itself. The list is already on screen by then; this leaves only the files that belong to it.</summary>
    private async Task LoadAsync()
    {
        try
        {
            await _project.LoadAsync(_closed.Token);
            if (_project.Documents.Length > 0) _scanner.Limit(_project.Documents);
            foreach (string folder in _project.Documents.Select(d => System.IO.Path.GetDirectoryName(d)!).Concat(_project.References).Distinct(ShaderScanner.PathComparer)) Watch(folder);
        }
        catch (OperationCanceledException) { return; }
        Loading = false;
        _send(new { type = "index" });
    }

    public async Task<PreviewResult> CompileAsync(string id, CancellationToken token)
    {
        if (_scanner.Find(id) is not { } shader)
            return new PreviewResult(false, "", null, null, [], [], [new Problem("This shader is no longer in the project.", null, null, 1, 1)], null, [], 0);
        if (_results.TryGetValue(id, out PreviewResult? result)) return result;
        int started = Volatile.Read(ref _version);
        result = await _compiler.CompileAsync(shader, token);
        if (started == Volatile.Read(ref _version)) _results[id] = result;
        return result;
    }

    /// <summary>Writes a shader for an engine in its own folder, over what an earlier export left there.</summary>
    public async Task<(string Folder, string[] Files, string[] Skipped)> ExportAsync(EngineRequest r, string folder, CancellationToken token)
    {
        ShaderEntry shader = _scanner.Find(r.Id) ?? throw new InvalidOperationException("This shader is no longer in the project.");
        CompiledCode code = await _compiler.CodeAsync(shader, token);
        string own = System.IO.Path.Combine(folder, shader.Name + " " + r.Engine);
        // The images go next to the shader.
        var images = new Dictionary<string, string>();
        var copies = new List<(string From, string To)>();
        foreach (EngineTexture t in r.Textures)
            if (t.Asset is { } id && Assets.PathOf(id) is { } p && File.Exists(p)) { string file = t.Name + System.IO.Path.GetExtension(p).ToLowerInvariant(); images[t.Name] = file; copies.Add((p, file)); }
        var skipped = new List<string>();
        EngineExport.Output[] files = await Task.Run(() => EngineExport.Write(code, r, images, skipped), token);
        if (r.Engine == "monogame")
        {
            // One file for every platform: a folder for each one, and what they share outside of them.
            string zip = shader.Name + " MonoGame.zip";
            Directory.CreateDirectory(folder);
            using (var memory = new MemoryStream())
            {
                using (var archive = new ZipArchive(memory, ZipArchiveMode.Create, leaveOpen: true))
                {
                    foreach (EngineExport.Output f in files) { await using Stream to = archive.CreateEntry(f.Name).Open(); await to.WriteAsync(f.Bytes, token); }
                    foreach ((string from, string to) in copies) archive.CreateEntryFromFile(from, to);
                }
                await File.WriteAllBytesAsync(System.IO.Path.Combine(folder, zip), memory.ToArray(), token);
            }
            return (folder, [zip], [.. skipped]);
        }
        Directory.CreateDirectory(own);
        foreach (EngineExport.Output f in files) await File.WriteAllBytesAsync(System.IO.Path.Combine(own, f.Name), f.Bytes, token);
        foreach ((string from, string to) in copies) File.Copy(from, System.IO.Path.Combine(own, to), overwrite: true);
        return (own, [.. files.Select(f => f.Name), .. copies.Select(c => c.To)], [.. skipped]);
    }

    /// <summary>A C# file of the project, or one that the errors of a shader mention.</summary>
    public bool Has(string path) => ShaderScanner.IsSource(path) && File.Exists(path) && (_scanner.Owns(path) || _results.Values.Any(r => r.Files.Contains(path) || r.Problems.Any(p => p.Path == path)));

    /// <summary>Restores the NuGet packages of the project. Returns the errors, or null when it worked.</summary>
    public async Task<string?> RestoreAsync(CancellationToken token)
    {
        if (Probe.FindDotnet() is not { } dotnet) return "The .NET SDK was not found. Install it from https://dotnet.microsoft.com/download.";
        var start = new ProcessStartInfo(dotnet) { WorkingDirectory = _scanner.Folder, RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true };
        foreach (string a in new[] { "restore", Path, "-nologo", "-v", "quiet" }) start.ArgumentList.Add(a);
        using Process p = Process.Start(start)!;
        try
        {
            string[] text = await Task.WhenAll(p.StandardOutput.ReadToEndAsync(token), p.StandardError.ReadToEndAsync(token));
            await p.WaitForExitAsync(token);
            if (p.ExitCode != 0) return string.Join("\n", (text[0] + "\n" + text[1]).Split('\n').Select(l => l.Trim()).Where(l => l.Contains("error", StringComparison.OrdinalIgnoreCase)).Distinct().Take(5)) is { Length: > 0 } e ? e : "dotnet restore failed.";
        }
        catch (OperationCanceledException) { try { p.Kill(entireProcessTree: true); } catch (InvalidOperationException) { } throw; }
        await ReloadAsync();
        return null;
    }

    private async Task ReloadAsync()
    {
        Interlocked.Increment(ref _version);
        _results.Clear();
        await LoadAsync();
        _send(new { type = "changed", paths = Shaders.Select(s => s.Path).Distinct() });
    }

    // ---- Changes on the disk, made by whatever editor the person uses ----

    private void Watch(string folder)
    {
        lock (_watchers)
        {
            if (_closed.IsCancellationRequested || !Directory.Exists(folder)
                || _watchers.Keys.Any(w => ShaderScanner.PathComparer.Equals(w, folder) || folder.StartsWith(w + System.IO.Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))) return;
            try
            {
                var w = new FileSystemWatcher(folder) { IncludeSubdirectories = true, InternalBufferSize = 64 * 1024, NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.FileName | NotifyFilters.DirectoryName };
                w.Changed += (_, e) => Touch(e.FullPath);
                w.Created += (_, e) => Touch(e.FullPath);
                w.Deleted += (_, e) => Touch(e.FullPath);
                w.Renamed += (_, e) => { Touch(e.OldFullPath); Touch(e.FullPath); };
                w.EnableRaisingEvents = true;
                _watchers[folder] = w;
            }
            catch (Exception e) when (e is IOException or ArgumentException or UnauthorizedAccessException) { }
        }
    }

    private void Touch(string path)
    {
        if (ShaderScanner.IsSource(path) ? _scanner.Owns(path) || !path.StartsWith(_scanner.Folder, StringComparison.OrdinalIgnoreCase) : IsProject(path)) _changed.Writer.TryWrite(path);
    }

    private bool IsProject(string path) => ShaderScanner.PathComparer.Equals(path, Path)
        || ShaderScanner.PathComparer.Equals(path, System.IO.Path.Combine(_scanner.Folder, "obj", "project.assets.json"));

    private async Task FollowAsync()
    {
        var batch = new HashSet<string>(ShaderScanner.PathComparer);
        try
        {
            while (await _changed.Reader.WaitToReadAsync(_closed.Token))
            {
                // A short pause joins the several events that one save produces.
                await Task.Delay(60, _closed.Token);
                while (_changed.Reader.TryRead(out string? path)) batch.Add(path);
                try
                {
                    if (batch.RemoveWhere(IsProject) > 0) await ReloadAsync();
                    if (batch.Count == 0) continue;
                    bool list = false;
                    foreach (string path in batch)
                    {
                        bool own = _scanner.Owns(path);
                        if (own) list |= _scanner.Scan(path);
                        await _project.RefreshAsync(path, own);
                    }
                    Interlocked.Increment(ref _version);
                    foreach ((string id, PreviewResult r) in _results)
                        if (!r.Ok || r.Files.Any(batch.Contains) || batch.Any(p => _scanner.Find(id)?.Path is { } own && ShaderScanner.PathComparer.Equals(p, own))) _results.TryRemove(id, out _);
                    if (list) _send(new { type = "index" });
                    _send(new { type = "changed", paths = batch });
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidOperationException) { }
                finally { batch.Clear(); }
            }
        }
        catch (OperationCanceledException) { }
    }

    public void Dispose()
    {
        _closed.Cancel();
        lock (_watchers) { foreach (FileSystemWatcher w in _watchers.Values) w.Dispose(); _watchers.Clear(); }
        Assets.Dispose();
        _project.Dispose();
    }
}
