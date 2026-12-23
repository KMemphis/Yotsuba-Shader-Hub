using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using YotsubaShader.Hub.Setup;

namespace YotsubaShader.Hub.Shaders;

internal sealed record CompileResult(bool Ok, string? Wgsl, string Log);

/// <summary>What the running compile is doing. Phase is "idle", "download" (NuGet packages) or "compile".</summary>
internal sealed record CompileProgress(string Phase, int Percent, string[] Log);

/// <summary>
/// Compiles one C# shader to WGSL with the user's installed `yotsuba` CLI, so the gallery runs the same compiler
/// the user builds with. Each compile writes Shader.cs into a small project kept under the Hub's data folder
/// (the NuGet packages are restored once and reused afterwards).
/// </summary>
internal sealed partial class ShaderCompiler
{
    private static readonly Dictionary<string, string> Packages = new(StringComparer.OrdinalIgnoreCase)
    {
        ["Hlsl"] = "YotsubaShader.HlslSyntax", ["Glsl"] = "YotsubaShader.GlslSyntax", ["Msl"] = "YotsubaShader.MslSyntax",
        ["Spirv"] = "YotsubaShader.SpirvSyntax", ["Wgsl"] = "YotsubaShader.WgslSyntax",
    };

    private const int MaxSource = 200_000;
    private static readonly TimeSpan Timeout = TimeSpan.FromMinutes(3);

    private readonly SemaphoreSlim _one = new(1, 1);
    private readonly string _root = Path.Combine(HubData.Dir, "shader-lab");

    private readonly object _progressLock = new();
    private readonly List<string> _log = [];
    private string _phase = "idle";
    private int _percent;

    public CompileProgress Progress
    {
        get { lock (_progressLock) return new(_phase, _percent, _log.TakeLast(60).ToArray()); }
    }

    private void Report(string phase, int? percent = null, string? line = null)
    {
        lock (_progressLock)
        {
            if (phase != _phase && phase != "compile") { _log.Clear(); _percent = 0; }
            _phase = phase;
            if (percent is { } p) _percent = Math.Max(_percent, p);
            if (line is not null) _log.Add(line);
        }
    }

    public async Task<CompileResult> CompileAsync(string code, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(code)) return new(false, null, "The shader is empty.");
        if (code.Length > MaxSource) return new(false, null, "The shader is too large.");

        var cli = Probe.CliPath();
        if (!File.Exists(cli)) return new(false, null, "The yotsuba CLI is not installed. Open the Install tab to set it up first.");

        await _one.WaitAsync(ct);
        try
        {
            var version = Probe.InstalledCliVersion() ?? (await Probe.RunAsync()).CliVersion;
            if (version is null) return new(false, null, "The yotsuba CLI is not installed. Open the Install tab to set it up first.");

            // One folder per set of syntax packages: the NuGet restore of a folder is only valid for its own references.
            var styles = UsedStyles(code);
            var dir = Path.Combine(_root, string.Join("-", styles).ToLowerInvariant() + "-" + version);
            Directory.CreateDirectory(dir);
            await File.WriteAllTextAsync(Path.Combine(dir, "Shader.cs"), code, ct);
            // Rewriting an identical project file would make dotnet think it changed.
            var project = Path.Combine(dir, "Shader.csproj");
            var wanted = Project(styles, version);
            if (!File.Exists(project) || await File.ReadAllTextAsync(project, ct) != wanted)
            {
                await File.WriteAllTextAsync(project, wanted, ct);
                var obj = Path.Combine(dir, "obj");
                if (Directory.Exists(obj)) Directory.Delete(obj, recursive: true);
            }
            var output = Path.Combine(dir, "out");
            if (Directory.Exists(output)) Directory.Delete(output, recursive: true);

            if (NeedsRestore(dir) && await RestoreAsync(dir, styles.Count, ct) is { } restoreError)
                return new(false, null, restoreError);

            Report("compile", 100);
            var (exit, log) = await RunAsync(cli, dir, ["compile", "Shader.csproj", "--target", "wgsl", "--output", "out"], ct);
            var files = Directory.Exists(output) ? Directory.GetFiles(output, "*.wgsl", SearchOption.AllDirectories) : [];
            if (exit == 0 && files.Length > 0)
                return new(true, string.Join("\n", await Task.WhenAll(files.Order().Select(f => File.ReadAllTextAsync(f, ct)))), "");
            return new(false, null, Condense(log, dir));
        }
        finally { Report("idle"); _one.Release(); }
    }

    /// <summary>True when the folder was never restored, or the packages it was restored against are gone.</summary>
    private static bool NeedsRestore(string dir)
    {
        var assets = Path.Combine(dir, "obj", "project.assets.json");
        if (!File.Exists(assets)) return true;
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(assets));
            var folders = doc.RootElement.GetProperty("packageFolders").EnumerateObject().Select(p => p.Name).ToList();
            return doc.RootElement.GetProperty("libraries").EnumerateObject()
                .Where(l => l.Value.TryGetProperty("path", out _))
                .Any(l => !folders.Any(f => Directory.Exists(Path.Combine(f, l.Value.GetProperty("path").GetString()!))));
        }
        catch (Exception e) when (e is System.Text.Json.JsonException or IOException or KeyNotFoundException) { return true; }
    }

    /// <summary>
    /// Restores the NuGet packages as a step of its own, so the UI can show what is being downloaded. NuGet reports no
    /// byte counts, so the percentage counts packages. Returns an error message, or null.
    /// </summary>
    private async Task<string?> RestoreAsync(string dir, int syntaxes, CancellationToken ct)
    {
        // Each syntax package, plus the language, concepts and metadata packages they bring with them.
        var expected = syntaxes + 3;
        var installed = 0;
        var errors = new List<string>();
        Report("download", 0, "Checking the NuGet packages this shader needs…");

        var dotnet = Probe.FindDotnet();
        if (dotnet is null) return "The .NET SDK was not found. Install it from https://dotnet.microsoft.com/download.";
        var psi = new ProcessStartInfo(dotnet) { WorkingDirectory = dir, RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true };
        foreach (var a in new[] { "restore", "Shader.csproj", "-v", "normal", "-nologo" }) psi.ArgumentList.Add(a);
        psi.Environment["DOTNET_CLI_UI_LANGUAGE"] = "en"; // the lines below are matched in English
        psi.Environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
        psi.Environment["DOTNET_NOLOGO"] = "1";

        using var p = Process.Start(psi)!;
        var lastOutput = Environment.TickCount64;
        void Pump(StreamReader r)
        {
            for (string? l; (l = r.ReadLine()) is not null;)
            {
                lastOutput = Environment.TickCount64;
                var line = l.Trim();
                if (InstalledLine().Match(line) is { Success: true } m)
                {
                    var count = Interlocked.Increment(ref installed);
                    // Reference packs of .NET itself are not counted in advance.
                    Report("download", Math.Min(95, count * 100 / Math.Max(expected + 1, count + 1)), $"Installed {m.Groups[1].Value} {m.Groups[2].Value}");
                }
                else if (DownloadLine().Match(line) is { Success: true } d)
                    Report("download", null, $"Downloading {d.Groups[1].Value}");
                else if (line.Contains("error", StringComparison.OrdinalIgnoreCase) && line.Contains("NU", StringComparison.Ordinal))
                    lock (errors) errors.Add(line.Replace(dir + Path.DirectorySeparatorChar, ""));
            }
        }
        var pumps = Task.WhenAll(Task.Run(() => Pump(p.StandardOutput)), Task.Run(() => Pump(p.StandardError)));
        try
        {
            while (!pumps.IsCompleted)
            {
                await Task.WhenAny(pumps, Task.Delay(1000, ct));
                ct.ThrowIfCancellationRequested();
                if (Environment.TickCount64 - lastOutput > Timeout.TotalMilliseconds) { p.Kill(entireProcessTree: true); return "The package download stopped responding. Check your internet connection and try again."; }
            }
            await p.WaitForExitAsync(ct);
        }
        catch (OperationCanceledException)
        {
            try { p.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
            throw;
        }
        if (p.ExitCode == 0) return null;
        lock (errors)
            return "The NuGet packages could not be downloaded. Check your internet connection and try again.\n" + string.Join("\n", errors.Distinct().Take(6));
    }

    [GeneratedRegex(@"^Installed (\S+) (\S+) from ")]
    private static partial Regex InstalledLine();

    [GeneratedRegex(@"^GET https?://\S+/([^/\s]+)\.nupkg$")]
    private static partial Regex DownloadLine();

    private static List<string> UsedStyles(string code)
    {
        var used = UsingSyntax().Matches(code).Select(m => m.Groups[1].Value).Where(Packages.ContainsKey).Distinct().Order().ToList();
        if (used.Count == 0) used.Add("Hlsl");
        return used;
    }

    private static string Project(List<string> used, string version)
    {
        var refs = new StringBuilder($"    <PackageReference Include=\"YotsubaShader.Language\" Version=\"{version}\" />\n");
        foreach (var u in used) refs.Append($"    <PackageReference Include=\"{Packages[u]}\" Version=\"{version}\" />\n");
        return $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFramework>net10.0</TargetFramework>
                <NuGetAudit>false</NuGetAudit>
                <OutputType>Library</OutputType>
                <ImplicitUsings>disable</ImplicitUsings>
              </PropertyGroup>
              <ItemGroup>
            {refs}  </ItemGroup>
            </Project>
            """;
    }

    private static async Task<(int Exit, string Log)> RunAsync(string cli, string dir, string[] args, CancellationToken ct)
    {
        var psi = new ProcessStartInfo(cli) { WorkingDirectory = dir, RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true };
        foreach (var a in args) psi.ArgumentList.Add(a);
        psi.Environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
        psi.Environment["DOTNET_NOLOGO"] = "1";
        // The CLI runs `dotnet restore`, and a GUI launch may not have dotnet on PATH.
        var dotnetDir = Probe.FindDotnet() is { } d ? Path.GetDirectoryName(d) : null;
        psi.Environment["PATH"] = string.Join(Path.PathSeparator, new[] { Path.GetDirectoryName(cli), dotnetDir, Environment.GetEnvironmentVariable("PATH") }.Where(s => !string.IsNullOrEmpty(s)));

        using var p = Process.Start(psi)!;
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(Timeout);
        try
        {
            var read = Task.WhenAll(p.StandardOutput.ReadToEndAsync(limit.Token), p.StandardError.ReadToEndAsync(limit.Token));
            await p.WaitForExitAsync(limit.Token);
            var text = await read;
            return (p.ExitCode, text[0] + "\n" + text[1]);
        }
        catch (OperationCanceledException)
        {
            try { p.Kill(entireProcessTree: true); } catch { /* already gone */ }
            if (ct.IsCancellationRequested) throw;
            return (-1, "The compiler took too long. Try again.");
        }
    }

    /// <summary>Keeps what the person can act on: the compiler's errors, without paths from the Hub's own workspace.</summary>
    private static string Condense(string log, string dir)
    {
        var lines = log.Replace("\r", "").Split('\n').Select(l => l.Replace(dir + Path.DirectorySeparatorChar, "").Trim()).Where(l => l.Length > 0).ToList();
        var errors = lines.Where(l => l.Contains("error", StringComparison.OrdinalIgnoreCase) || l.Contains(".wgsl:")).Distinct().Take(12).ToList();
        var picked = errors.Count > 0 ? errors : lines.TakeLast(8).ToList();
        var text = string.Join("\n", picked);
        return text.Length > 4000 ? text[..4000] : text;
    }

    [GeneratedRegex(@"using\s+(?:static\s+)?YotsubaShader\.(Hlsl|Glsl|Msl|Spirv|Wgsl)Syntax\b")]
    private static partial Regex UsingSyntax();
}
