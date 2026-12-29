using System.Collections.Concurrent;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.MSBuild;
using Microsoft.CodeAnalysis.Text;
using YotsubaShader.Hub.Setup;

namespace YotsubaShader.Hub.Viewer;

/// <summary>The C# project the person opened, loaded with its real references and options.</summary>
internal sealed class ShaderProject(string path) : IDisposable
{
    private sealed class Loaded
    {
        public required MSBuildWorkspace Workspace;
        public required ProjectId Id;
        /// <summary>Every [ShaderStage] is hidden here; CompilationAsync brings back the ones of a single class.</summary>
        public required Solution Quiet;
    }

    private readonly SemaphoreSlim _gate = new(1, 1);
    private Loaded? _loaded;
    private DateTime _stamp;

    public string Path { get; } = path;

    /// <summary>Why the project could not load, or null.</summary>
    public string? Problem { get; private set; }

    /// <summary>The files of the project; empty while it is not loaded.</summary>
    public string[] Documents { get; private set; } = [];

    /// <summary>The folders of the projects this one references, whose code its shaders may use.</summary>
    public string[] References { get; private set; } = [];

    /// <summary>The text of a file, or null when it does not exist. An editor may be writing it right now, so it waits a little.</summary>
    public static string? TextOf(string path)
    {
        for (int attempt = 0; ; attempt++)
        {
            try { return File.Exists(path) ? File.ReadAllText(path) : null; }
            catch (IOException) when (attempt < 5) { Thread.Sleep(20); }
        }
    }

    /// <summary>Opens the project, or opens it again when it or its restored packages changed.</summary>
    public async Task LoadAsync(CancellationToken token)
    {
        await _gate.WaitAsync(token);
        try { await EnsureAsync(token); }
        finally { _gate.Release(); }
    }

    private async Task EnsureAsync(CancellationToken token)
    {
        DateTime stamp = Stamp();
        if (stamp == _stamp && (_loaded is not null || Problem is not null)) return;
        _loaded?.Workspace.Dispose();
        (_loaded, Problem) = await OpenAsync(token);
        _stamp = stamp;
        Solution? s = _loaded?.Quiet;
        Documents = s?.GetProject(_loaded!.Id)!.Documents.Select(d => d.FilePath).OfType<string>().Where(ShaderScanner.IsSource).ToArray() ?? [];
        References = s?.Projects.Where(p => p.Id != _loaded!.Id && p.FilePath is not null).Select(p => System.IO.Path.GetDirectoryName(p.FilePath)!).Distinct().ToArray() ?? [];
    }

    /// <summary>Applies the text a file has now on the disk.</summary>
    public async Task RefreshAsync(string file, bool own)
    {
        await _gate.WaitAsync();
        try
        {
            if (_loaded is not { } p) return;
            string? text = TextOf(file);
            var documents = p.Quiet.GetDocumentIdsWithFilePath(file);
            if (documents.Length > 0)
                foreach (DocumentId id in documents)
                    p.Quiet = text is null ? p.Quiet.RemoveDocument(id) : p.Quiet.WithDocumentText(id, ShaderScanner.Only(SourceText.From(text), null));
            else if (text is not null && own)
                p.Quiet = p.Quiet.AddDocument(DocumentId.CreateNewId(p.Id), System.IO.Path.GetFileName(file), ShaderScanner.Only(SourceText.From(text), null), filePath: file);
        }
        finally { _gate.Release(); }
    }

    /// <summary>A compilation where the only shader is <paramref name="shader"/>, or why the project could not open.</summary>
    public async Task<(CSharpCompilation? Compilation, string? Problem)> CompilationAsync(ShaderEntry shader, CancellationToken token)
    {
        await _gate.WaitAsync(token);
        try
        {
            await EnsureAsync(token);
            if (_loaded is not { } p) return (null, Problem);
            var ids = p.Quiet.GetDocumentIdsWithFilePath(shader.Path).Where(d => d.ProjectId == p.Id).ToArray();
            if (ids.Length == 0) return (null, $"{shader.File} is not part of {System.IO.Path.GetFileName(Path)}.");
            Solution solution = p.Quiet;
            foreach (Document document in p.Quiet.GetProject(p.Id)!.Documents)
            {
                // A partial shader class can live in several files.
                if (document.FilePath is null || (document.Id != ids[0] && !await MentionsPartialAsync(document, shader, token))) continue;
                if (TextOf(document.FilePath) is { } text)
                    solution = solution.WithDocumentText(document.Id, ShaderScanner.Only(SourceText.From(text), shader.Class));
            }
            return ((CSharpCompilation?)await solution.GetProject(p.Id)!.GetCompilationAsync(token), null);
        }
        finally { _gate.Release(); }
    }

    private static async Task<bool> MentionsPartialAsync(Document document, ShaderEntry shader, CancellationToken token) =>
        (await document.GetTextAsync(token)).ToString().Contains("partial class " + shader.Name, StringComparison.Ordinal);

    /// <summary>Changes when the project or its restored packages change.</summary>
    private DateTime Stamp()
    {
        DateTime a = File.GetLastWriteTimeUtc(Path), b = File.GetLastWriteTimeUtc(System.IO.Path.Combine(System.IO.Path.GetDirectoryName(Path)!, "obj", "project.assets.json"));
        return a > b ? a : b;
    }

    private async Task<(Loaded?, string?)> OpenAsync(CancellationToken token)
    {
        string name = System.IO.Path.GetFileName(Path);
        // MSBuild runs in a process of its own that Roslyn starts with `dotnet`, and a GUI launch may not have it on PATH.
        if (Probe.FindDotnet() is not { } dotnet) return (null, "The .NET SDK was not found, so the packages of this project are not used.");
        string folder = System.IO.Path.GetDirectoryName(dotnet)!, search = Environment.GetEnvironmentVariable("PATH") ?? "";
        if (!search.Split(System.IO.Path.PathSeparator).Contains(folder)) Environment.SetEnvironmentVariable("PATH", folder + System.IO.Path.PathSeparator + search);

        var workspace = MSBuildWorkspace.Create();
        var problems = new ConcurrentQueue<string>();
        workspace.RegisterWorkspaceFailedHandler(e => { if (e.Diagnostic.Kind == WorkspaceDiagnosticKind.Failure) problems.Enqueue(e.Diagnostic.Message); });
        try
        {
            Project project = await workspace.OpenProjectAsync(Path, cancellationToken: token);
            Compilation? compilation = await project.GetCompilationAsync(token);
            if (compilation is null || compilation.GetSpecialType(SpecialType.System_Object).TypeKind == TypeKind.Error
                || compilation.GetTypeByMetadataName("YotsubaShader.Language.ShaderStageAttribute") is null)
            {
                workspace.Dispose();
                problems.TryPeek(out string? why);
                return (null, $"The NuGet packages of {name} are not restored, or it does not reference YotsubaShader. {why}".Trim());
            }
            Solution quiet = project.Solution;
            foreach (Document document in quiet.Projects.SelectMany(p => p.Documents))
            {
                if (document.FilePath is null) continue;
                SourceText disk = await document.GetTextAsync(token), hidden = ShaderScanner.Only(disk, null);
                if (!ReferenceEquals(hidden, disk)) quiet = quiet.WithDocumentText(document.Id, hidden);
            }
            return (new Loaded { Workspace = workspace, Id = project.Id, Quiet = quiet }, null);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            workspace.Dispose();
            return (null, $"{name} could not be opened: {e.Message}");
        }
    }

    public void Dispose() => _loaded?.Workspace.Dispose();
}
