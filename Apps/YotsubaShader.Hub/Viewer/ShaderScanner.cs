using System.Collections.Concurrent;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace YotsubaShader.Hub.Viewer;

/// <summary>One shader class of the project.</summary>
internal sealed record ShaderEntry(string Id, string Path, string File, string Class, string Name, string? Style, string[] Stages, int Line);

/// <summary>
/// Finds the shader classes of a project by reading the C# syntax only: a class is a shader when one of its methods has
/// [ShaderStage]. The list appears at once from the folder; when the project has loaded, <see cref="Limit"/> leaves exactly
/// the files that are part of it.
/// </summary>
internal sealed partial class ShaderScanner(string folder)
{
    private static readonly HashSet<string> Skipped = new(StringComparer.OrdinalIgnoreCase) { "bin", "obj", "node_modules", "packages", "artifacts", "TestResults" };

    private readonly ConcurrentDictionary<string, ShaderEntry[]> _files = new(PathComparer);
    /// <summary>Files of the folder that the project leaves out, and files from elsewhere that it links.</summary>
    private volatile HashSet<string> _excluded = new(PathComparer), _linked = new(PathComparer);

    public static StringComparer PathComparer => OperatingSystem.IsLinux() ? StringComparer.Ordinal : StringComparer.OrdinalIgnoreCase;

    public string Folder { get; } = Path.GetFullPath(folder);

    public ShaderEntry[] All => _files.Values.SelectMany(v => v).OrderBy(s => s.File, StringComparer.OrdinalIgnoreCase).ThenBy(s => s.Line).ToArray();

    public ShaderEntry? Find(string id) => _files.Values.SelectMany(v => v).FirstOrDefault(s => s.Id == id);

    public void ScanFolder() => ScanFiles(Sources(Folder));

    /// <summary>Keeps the documents of the loaded project and nothing else. Returns true when the list of shaders changed.</summary>
    public bool Limit(IEnumerable<string> documents)
    {
        string[] before = All.Select(s => s.Id).ToArray();
        var own = documents.Where(d => !Inside(d) || !InSkippedFolder(d)).ToHashSet(PathComparer);
        _excluded = Sources(Folder).Where(f => !own.Contains(f)).ToHashSet(PathComparer);
        _linked = own.Where(d => !Inside(d)).ToHashSet(PathComparer);
        ScanFiles(own);
        return !All.Select(s => s.Id).SequenceEqual(before);
    }

    private void ScanFiles(IEnumerable<string> files)
    {
        var seen = new ConcurrentDictionary<string, byte>(PathComparer);
        Parallel.ForEach(files, new ParallelOptions { MaxDegreeOfParallelism = Math.Max(2, Environment.ProcessorCount / 2) }, file => { seen[file] = 0; Scan(file); });
        foreach (string old in _files.Keys) if (!seen.ContainsKey(old)) _files.TryRemove(old, out _);
    }

    /// <summary>Reads one file again. Returns true when the list of shaders changed.</summary>
    public bool Scan(string path)
    {
        _files.TryGetValue(path, out ShaderEntry[]? before);
        ShaderEntry[] now = [];
        try
        {
            string text = ShaderProject.TextOf(path) ?? "";
            if (text.Contains("ShaderStage", StringComparison.Ordinal)) now = Read(path, text);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
        if (now.Length == 0) _files.TryRemove(path, out _); else _files[path] = now;
        return !Same(before ?? [], now);
    }

    private static bool Same(ShaderEntry[] a, ShaderEntry[] b) =>
        a.Length == b.Length && a.Zip(b).All(p => p.First.Id == p.Second.Id && p.First.Line == p.Second.Line && p.First.Stages.SequenceEqual(p.Second.Stages));

    /// <summary>A C# file of the project, or a new one that the project takes on its own.</summary>
    public bool Owns(string path) => IsSource(path) && (_linked.Contains(path) || Inside(path) && !InSkippedFolder(path) && !_excluded.Contains(path));

    public static bool IsSource(string path) => path.EndsWith(".cs", StringComparison.OrdinalIgnoreCase);

    private bool Inside(string path) =>
        path.StartsWith(Folder + Path.DirectorySeparatorChar, OperatingSystem.IsLinux() ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase);

    private bool InSkippedFolder(string path) => Path.GetRelativePath(Folder, path).Split('/', '\\').SkipLast(1).Any(Skip);

    private static bool Skip(string folder) => folder.StartsWith('.') || Skipped.Contains(folder);

    private static IEnumerable<string> Sources(string folder)
    {
        var pending = new Stack<string>();
        pending.Push(folder);
        while (pending.TryPop(out string? current))
        {
            string[] files, folders;
            try { files = Directory.GetFiles(current, "*.cs"); folders = Directory.GetDirectories(current); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { continue; }
            foreach (string f in files) yield return f;
            foreach (string d in folders)
                if (!Skip(Path.GetFileName(d)) && (File.GetAttributes(d) & FileAttributes.ReparsePoint) == 0) pending.Push(d);
        }
    }

    private ShaderEntry[] Read(string path, string text)
    {
        string relative = Path.GetRelativePath(Folder, path).Replace('\\', '/');
        var found = new List<ShaderEntry>();
        foreach (TypeDeclarationSyntax type in CSharpSyntaxTree.ParseText(text, path: path).GetRoot().DescendantNodes().OfType<TypeDeclarationSyntax>())
        {
            string[] stages = StagesOf(type);
            if (stages.Length == 0) continue;
            string full = FullName(type);
            found.Add(new ShaderEntry(relative + "|" + full, path, relative, full, type.Identifier.Text, StyleOf(text), stages, type.Identifier.GetLocation().GetLineSpan().StartLinePosition.Line + 1));
        }
        return found.ToArray();
    }

    public static string[] StagesOf(TypeDeclarationSyntax type) => type.Members.OfType<MethodDeclarationSyntax>()
        .SelectMany(m => m.AttributeLists).SelectMany(l => l.Attributes).Where(IsStage)
        .Select(a => a.ArgumentList?.Arguments.FirstOrDefault()?.Expression switch
        {
            MemberAccessExpressionSyntax m => m.Name.Identifier.Text,
            IdentifierNameSyntax i => i.Identifier.Text,
            _ => "",
        }).Where(s => s.Length > 0).Distinct().ToArray();

    public static bool IsStage(AttributeSyntax a) => a.Name.ToString().Split('.', ':')[^1] is "ShaderStage" or "ShaderStageAttribute";

    /// <summary>Namespace.Outer.Inner, the way the compiler names the class.</summary>
    public static string FullName(TypeDeclarationSyntax type)
    {
        string name = type.Identifier.Text;
        for (SyntaxNode? n = type.Parent; n is not null; n = n.Parent)
            name = n switch
            {
                TypeDeclarationSyntax t => t.Identifier.Text + "." + name,
                BaseNamespaceDeclarationSyntax ns => ns.Name + "." + name,
                _ => name,
            };
        return name;
    }

    /// <summary>
    /// The source with every [ShaderStage] outside <paramref name="keep"/> replaced by spaces, so the compiler only
    /// translates the class being previewed. Every position in the file stays where it was.
    /// </summary>
    public static SourceText Only(SourceText source, string? keep)
    {
        string text = source.ToString();
        if (!text.Contains("ShaderStage", StringComparison.Ordinal)) return source;
        char[]? chars = null;
        foreach (AttributeSyntax a in CSharpSyntaxTree.ParseText(text).GetRoot().DescendantNodes().OfType<AttributeSyntax>().Where(IsStage))
        {
            if (keep is not null && a.FirstAncestorOrSelf<TypeDeclarationSyntax>() is { } owner && FullName(owner) == keep) continue;
            if (a.Parent is not AttributeListSyntax list) continue;
            chars ??= text.ToCharArray();
            for (int i = list.SpanStart; i < list.Span.End; i++) if (chars[i] is not ('\r' or '\n')) chars[i] = ' ';
        }
        return chars is null ? source : SourceText.From(new string(chars), source.Encoding);
    }

    public static string? StyleOf(string text)
    {
        Match m = StyleUsing().Match(text);
        if (m.Success) return m.Groups[1].Value.ToLowerInvariant();
        if (text.Contains("[SV_") || text.Contains("cbuffer") || text.Contains("RegisterPrefix")) return "hlsl";
        if (text.Contains("gl_Position") || text.Contains("sampler2D")) return "glsl";
        return null;
    }

    [GeneratedRegex(@"using\s+(?:static\s+)?YotsubaShader\.(Hlsl|Glsl|Msl|Spirv|Wgsl)Syntax")] private static partial Regex StyleUsing();
}
