using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using YotsubaShader.Compiler.Library;
using YotsubaShader.Extensions;
using YotsubaShader.IR.Intermediate.Slot;
using YotsubaShader.IR.Intermediate.Slot.Types;
using YotsubaShader.IR.Intermediate.Types;
using YotsubaShader.Roslyn;
using IRStage = YotsubaShader.IR.Intermediate.Stage;
using Storage = YotsubaShader.IR.Intermediate.Storage;
using ComputeParams = YotsubaShader.IR.Intermediate.ComputeParams;

namespace YotsubaShader.Hub.Viewer;

internal sealed record Problem(string Message, string? Id, string? Path, int Line, int Column);
/// <summary>A vertex input: its name in WGSL and what the C# declares ("Normal0", "TextureCoordinate0"...).</summary>
internal sealed record VertexInput(string Name, string Label, string? Semantic);
internal sealed record StageInfo(string Name, string Stage, int[]? Threads, VertexInput[] Inputs);
internal sealed record Hint(double? Min, double? Max, double? Step, bool? Color, double[]? Default, string? Text);
internal sealed record PreviewResult(bool Ok, string Class, string? Hash, string? Wgsl, StageInfo[] Stages, Dictionary<string, Hint> Hints,
    Problem[] Problems, string? Note, string[] Files, long Ms);

/// <summary>Compiles one shader class to WGSL with the YotsubaShader compiler.</summary>
internal sealed partial class PreviewCompiler(ShaderProject project)
{
    private static readonly string[] Styles = ["Hlsl", "Glsl", "Msl", "Spirv", "Wgsl"];
    private static readonly Lazy<MetadataReference[]> References = new(() =>
        ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!).Split(Path.PathSeparator)
        .Where(p => Path.GetFileName(p) is var n && (n.StartsWith("System.") || n is "mscorlib.dll" or "netstandard.dll" || n.StartsWith("YotsubaShader.")))
        .Select(p => (MetadataReference)MetadataReference.CreateFromFile(p)).ToArray());
    private static readonly ConcurrentDictionary<string, string> Usings = new();

    // The compiler keeps its state per thread and per call, so shaders compile one at a time.
    private readonly SemaphoreSlim _one = new(1, 1);

    public async Task<PreviewResult> CompileAsync(ShaderEntry shader, CancellationToken token)
    {
        var clock = Stopwatch.StartNew();
        (CSharpCompilation? compilation, string? problem) = await project.CompilationAsync(shader, token);
        string? note = null;
        if (compilation is null)
        {
            // The project does not load: the file is compiled with the others of its folder and the packages the Hub carries.
            if (ShaderProject.TextOf(shader.Path) is not { } text) return Failed(shader.Class, clock, new Problem("The file no longer exists.", null, shader.Path, 1, 1));
            compilation = Standalone(text, shader.Style, shader.Path, shader.Class);
            note = problem;
        }
        return await RunAsync(compilation, shader.Class, note, clock, token);
    }

    /// <summary>Compiles a small shader without any project, to check that the compiler and its native library work on this platform.</summary>
    public static async Task<(bool Ok, string Detail)> CheckAsync()
    {
        const string code = """
            using YotsubaShader.GlslSyntax;
            using YotsubaShader.GlslSyntax.Types;
            using YotsubaShader.Language;
            public class Check
            {
                [ShaderStage(Stage.Fragment)]
                public vec4 Fragment() => new vec4(1f, 0f, 0f, 1f);
            }
            """;
        string folder = Directory.CreateTempSubdirectory("yotsuba-check").FullName;
        try
        {
            PreviewResult r = await Task.Run(() => Run(Standalone(code, "glsl", Path.Combine(folder, "Check.cs"), "Check"), "Check", null, Stopwatch.StartNew(), default));
            return (r.Ok && r.Wgsl!.Contains("@fragment"), string.Join(" ", r.Problems.Select(p => p.Message)));
        }
        finally { Directory.Delete(folder, recursive: true); }
    }

    private static PreviewResult Failed(string name, Stopwatch clock, params Problem[] problems) =>
        new(false, name, null, null, [], [], problems, null, [], clock.ElapsedMilliseconds);

    private static CSharpCompilation Standalone(string text, string? style, string path, string name)
    {
        var options = new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, allowUnsafe: true, nullableContextOptions: NullableContextOptions.Disable);
        // The other files of the folder, where the types that several shaders share usually are.
        SyntaxTree[] others = Directory.EnumerateFiles(Path.GetDirectoryName(path)!, "*.cs").Where(f => !ShaderScanner.PathComparer.Equals(f, path)).Take(200)
            .Select(f => ShaderProject.TextOf(f) is { } t ? CSharpSyntaxTree.ParseText(ShaderScanner.Only(Microsoft.CodeAnalysis.Text.SourceText.From(t), null), path: f) : null).OfType<SyntaxTree>().ToArray();
        CSharpCompilation With(string? s)
        {
            var trees = new List<SyntaxTree>();
            if (s is not null) trees.Add(CSharpSyntaxTree.ParseText(GlobalUsings(s), path: "GlobalUsings.g.cs"));
            trees.Add(CSharpSyntaxTree.ParseText(ShaderScanner.Only(Microsoft.CodeAnalysis.Text.SourceText.From(text), name), path: path));
            trees.AddRange(others);
            return CSharpCompilation.Create("Shader", trees, References.Value, options);
        }
        if (ExplicitUsing().IsMatch(text)) return With(null);
        string? known = style switch { "vulkan" => "Spirv", null => null, _ => Styles.FirstOrDefault(s => s.Equals(style, StringComparison.OrdinalIgnoreCase)) };
        if (known is not null) return With(known);
        return Styles.Select(With).MinBy(c => c.GetDiagnostics().Count(d => d.Severity == DiagnosticSeverity.Error))!;
    }

    /// <summary>The namespaces of a syntax package, read from its assembly.</summary>
    private static string GlobalUsings(string style) => Usings.GetOrAdd(style, s =>
    {
        Assembly assembly = Assembly.Load($"YotsubaShader.{s}Syntax");
        Type[] types;
        try { types = assembly.GetTypes(); } catch (ReflectionTypeLoadException e) { types = e.Types.Where(t => t is not null).ToArray()!; }
        types = types.Where(t => t.IsPublic && t.Namespace?.StartsWith($"YotsubaShader.{s}Syntax") == true).ToArray();
        var text = new StringBuilder("global using YotsubaShader.Language;\n");
        foreach (string n in types.Select(t => t.Namespace!).Distinct().Order(StringComparer.Ordinal)) text.Append($"global using {n};\n");
        foreach (Type t in types.Where(t => t.IsAbstract && t.IsSealed && t.Namespace!.Contains(".Methods"))) text.Append($"global using static {t.FullName};\n");
        return text.ToString();
    });

    private async Task<PreviewResult> RunAsync(CSharpCompilation compilation, string name, string? note, Stopwatch clock, CancellationToken token)
    {
        await _one.WaitAsync(token);
        try { return await Task.Run(() => Run(compilation, name, note, clock, token), token); }
        finally { _one.Release(); }
    }

    /// <summary>The shader as the compiler gives it, for the engines. It throws with what is wrong when it does not compile.</summary>
    public async Task<CompiledCode> CodeAsync(ShaderEntry shader, CancellationToken token)
    {
        CSharpCompilation compilation = (await project.CompilationAsync(shader, token)).Compilation
            ?? Standalone(ShaderProject.TextOf(shader.Path) ?? throw new FileNotFoundException("The file no longer exists."), shader.Style, shader.Path, shader.Class);
        await _one.WaitAsync(token);
        try
        {
            return await Task.Run(() =>
            {
                var failures = new List<ShaderFailure>();
                return CSharpToSpirvCompiler.Compile(compilation, failures, token).FirstOrDefault(c => c.CSharpFullClassName == shader.Class)
                    ?? throw new InvalidOperationException(failures.FirstOrDefault()?.Message ?? "The shader has errors. Fix them first.");
            }, token);
        }
        finally { _one.Release(); }
    }

    private static PreviewResult Run(CSharpCompilation compilation, string name, string? note, Stopwatch clock, CancellationToken token)
    {
        TypeDeclarationSyntax[] used = Dependencies(compilation, name, token);
        string[] files = used.Select(t => t.SyntaxTree.FilePath).Where(Path.IsPathRooted).Distinct(ShaderScanner.PathComparer).ToArray();
        PreviewResult Fail(IEnumerable<Problem> problems) => new(false, name, null, null, [], [], problems.Take(30).ToArray(), note, files, clock.ElapsedMilliseconds);

        // The compiler expects C# without errors, but only in what this shader uses: the rest of the project may be half written.
        Problem[] errors = used.Select(t => t.SyntaxTree).Distinct()
            .SelectMany(t => compilation.GetSemanticModel(t).GetDiagnostics(cancellationToken: token)
                .Where(d => d.Severity == DiagnosticSeverity.Error && used.Any(u => u.SyntaxTree == t && u.FullSpan.IntersectsWith(d.Location.SourceSpan)) || IsSyntaxError(d)))
            .Select(ToProblem).Distinct().ToArray();
        if (errors.Length > 0) return Fail(errors);

        try
        {
            var failures = new List<ShaderFailure>();
            CompiledCode? code = CSharpToSpirvCompiler.Compile(compilation, failures, token).FirstOrDefault(c => c.CSharpFullClassName == name);
            if (code is null)
                return Fail(failures.SelectMany(f => f.Diagnostics.Count > 0 ? f.Diagnostics.Select(ToProblem) : [new Problem(f.Message, null, files.FirstOrDefault(), LineOf(used, name), 1)])
                    .DefaultIfEmpty(new Problem("The compiler did not find this shader class.", null, files.FirstOrDefault(), LineOf(used, name), 1)));
            string wgsl = Naga.ToWgsl(code.SpirV);
            StageInfo[] stages = code.Reflection.IntermediateLanguage.Functions.Where(f => f.Stage != IRStage.None).Select(f => new StageInfo(f.HumanName, f.Stage.ToString(),
                f.ExtraParams is ComputeParams c ? [(int)c.X, (int)c.Y, (int)c.Z] : null,
                f.Stage == IRStage.Vertex ? f.Inputs.SelectMany(i => Inputs(i)).ToArray() : [])).ToArray();
            string hash = Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(wgsl)))[..16];
            return new(true, name, hash, wgsl, stages, Hints(used), [], note, files, clock.ElapsedMilliseconds);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            Problem[] elsewhere = compilation.GetDiagnostics(token).Where(d => d.Severity == DiagnosticSeverity.Error).Select(ToProblem).ToArray();
            return Fail(elsewhere.Prepend(new Problem(e.Message, null, files.FirstOrDefault(), LineOf(used, name), 1)));
        }
    }

    private static bool IsSyntaxError(Diagnostic d) => d.Severity == DiagnosticSeverity.Error && d.Id is "CS1002" or "CS1003" or "CS1513" or "CS1514" or "CS1519" or "CS1022";

    private static int LineOf(TypeDeclarationSyntax[] used, string name) =>
        used.FirstOrDefault(t => ShaderScanner.FullName(t) == name)?.Identifier.GetLocation().GetLineSpan().StartLinePosition.Line + 1 ?? 1;

    private static Problem ToProblem(Diagnostic d)
    {
        FileLinePositionSpan at = d.Location.GetLineSpan();
        return new(d.GetMessage(CultureInfo.InvariantCulture), d.Id, Path.IsPathRooted(at.Path) ? at.Path : null, at.StartLinePosition.Line + 1, at.StartLinePosition.Character + 1);
    }

    /// <summary>The shader class plus every type of the project it reaches: structs, helper classes, constants.</summary>
    private static TypeDeclarationSyntax[] Dependencies(CSharpCompilation compilation, string name, CancellationToken token)
    {
        var found = new List<TypeDeclarationSyntax>();
        var seen = new HashSet<INamedTypeSymbol>(SymbolEqualityComparer.Default);
        var pending = new Queue<INamedTypeSymbol>();
        void Add(INamedTypeSymbol? type)
        {
            type = type?.OriginalDefinition;
            if (type is not null && type.DeclaringSyntaxReferences.Length > 0 && seen.Add(type)) pending.Enqueue(type);
        }
        foreach (SyntaxTree tree in compilation.SyntaxTrees)
            foreach (TypeDeclarationSyntax t in tree.GetRoot(token).DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax or TypeDeclarationSyntax).OfType<TypeDeclarationSyntax>())
                if (t.Identifier.Text == name[(name.LastIndexOf('.') + 1)..] && ShaderScanner.FullName(t) == name)
                    Add(compilation.GetSemanticModel(tree).GetDeclaredSymbol(t, token));
        while (pending.TryDequeue(out INamedTypeSymbol? type))
            foreach (SyntaxReference reference in type.DeclaringSyntaxReferences)
            {
                if (reference.GetSyntax(token) is not TypeDeclarationSyntax declaration) continue;
                found.Add(declaration);
                SemanticModel model = compilation.GetSemanticModel(declaration.SyntaxTree);
                foreach (SimpleNameSyntax id in declaration.DescendantNodes().OfType<SimpleNameSyntax>())
                {
                    ISymbol? s = model.GetSymbolInfo(id, token).Symbol;
                    Add(s as INamedTypeSymbol ?? s?.ContainingType);
                    if (s is IFieldSymbol { Type: IArrayTypeSymbol { ElementType: INamedTypeSymbol e } }) Add(e);
                }
            }
        return found.ToArray();
    }

    private static IEnumerable<VertexInput> Inputs(Storage s, string? parent = null)
    {
        string label = parent is null ? s.HumanName : parent + "." + s.HumanName;
        if (s is CustomStruct members)
        {
            foreach (Storage m in members.Properties) foreach (VertexInput i in Inputs(m, label)) yield return i;
            yield break;
        }
        if (s.Slot is BuiltInSlot) yield break;
        yield return new(label.Replace('.', '_'), label[(label.IndexOf('.') + 1)..], s.Slot switch
        {
            VertexSlot v => $"{v.Semantic.Usage}{v.Semantic.Index}",
            LocationSlot l => $"Location{l.Location}",
            _ => null,
        });
    }

    /// <summary>
    /// What the comment after a field says about its control: // ui: 0..2, // ui: 0..1 step 0.01 default 0.5, // ui: color.
    /// Any other comment, or the summary above the field, becomes the tooltip.
    /// </summary>
    private static Dictionary<string, Hint> Hints(TypeDeclarationSyntax[] types)
    {
        var hints = new Dictionary<string, Hint>();
        foreach (FieldDeclarationSyntax field in types.SelectMany(t => t.Members.OfType<FieldDeclarationSyntax>()))
        {
            string comment = string.Join(" ", field.GetTrailingTrivia().Where(t => t.IsKind(SyntaxKind.SingleLineCommentTrivia)).Select(t => t.ToString().TrimStart('/').Trim()));
            Match ui = Ui().Match(comment);
            string? text = ui.Success ? comment[..ui.Index].Trim() : comment;
            if (text.Length == 0)
                text = Tags().Replace(string.Join(" ", field.GetLeadingTrivia().Where(t => t.IsKind(SyntaxKind.SingleLineDocumentationCommentTrivia)).Select(t => t.ToFullString().Replace("///", " "))), " ");
            text = Spaces().Replace(text, " ").Trim();
            double? min = null, max = null, step = null; bool? color = null; double[]? initial = null;
            if (ui.Success)
            {
                string rule = ui.Groups[1].Value;
                if (Range().Match(rule) is { Success: true } r) { min = Number(r.Groups[1]); max = Number(r.Groups[2]); }
                if (Step().Match(rule) is { Success: true } s) step = Number(s.Groups[1]);
                if (Default().Match(rule) is { Success: true } d)
                    initial = d.Groups[1].Value.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).Select(v => double.Parse(v, CultureInfo.InvariantCulture)).ToArray();
                if (rule.Contains("color", StringComparison.OrdinalIgnoreCase)) color = true;
            }
            if (!ui.Success && text.Length == 0) continue;
            foreach (VariableDeclaratorSyntax v in field.Declaration.Variables)
                hints[v.Identifier.Text] = new Hint(min, max, step, color, initial, text.Length == 0 ? null : text);
        }
        return hints;
    }

    private static double Number(Group g) => double.Parse(g.Value, CultureInfo.InvariantCulture);

    [GeneratedRegex(@"using\s+(?:static\s+)?YotsubaShader\.\w+Syntax")] private static partial Regex ExplicitUsing();
    [GeneratedRegex(@"\bui:\s*(.*)$", RegexOptions.IgnoreCase)] private static partial Regex Ui();
    [GeneratedRegex(@"(-?\d*\.?\d+)\s*\.\.\s*(-?\d*\.?\d+)")] private static partial Regex Range();
    [GeneratedRegex(@"step\s+(\d*\.?\d+)")] private static partial Regex Step();
    [GeneratedRegex(@"default\s+(-?\d*\.?\d+(?:\s*,\s*-?\d*\.?\d+)*)")] private static partial Regex Default();
    [GeneratedRegex("<[^>]+>")] private static partial Regex Tags();
    [GeneratedRegex(@"\s+")] private static partial Regex Spaces();
}
