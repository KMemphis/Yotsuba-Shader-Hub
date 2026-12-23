using System.Diagnostics;

namespace YotsubaShader.Hub.Setup;

internal sealed record InstallEvent(string Type, string? Step, string? Message);

/// <summary>Runs the selected components one after another and records every event so a late UI can replay them.</summary>
internal sealed class InstallJob
{
    private readonly List<InstallEvent> _events = [];
    private readonly object _lock = new();

    private volatile string _lastLine = "";

    /// <summary>What went wrong, in the user's terms: the last thing the tool printed, plus a hint when it was the network.</summary>
    private string Describe(int code)
    {
        var line = _lastLine.Trim();
        var network = line.Contains("SSL", StringComparison.OrdinalIgnoreCase) || line.Contains("Sin respuesta", StringComparison.OrdinalIgnoreCase)
            || line.Contains("timed out", StringComparison.OrdinalIgnoreCase) || line.Contains("No such host", StringComparison.OrdinalIgnoreCase)
            || line.Contains("connection", StringComparison.OrdinalIgnoreCase) || line.Contains("conexión", StringComparison.OrdinalIgnoreCase);
        var detail = line.Length > 0 ? line : $"Exited with code {code}.";
        return network ? $"{detail}{(detail.EndsWith('.') ? "" : ".")} Check your internet connection and try again." : detail;
    }

    private static readonly TimeSpan StallLimit = TimeSpan.FromMinutes(5);

    public bool Running { get; private set; }

    /// <summary>Raised before "done" reaches the UI, so whatever the UI reads next is already fresh.</summary>
    public event Action? Finished;

    public IReadOnlyList<InstallEvent> Snapshot(int from)
    {
        lock (_lock) return _events.Skip(from).ToList();
    }

    private void Emit(string type, string? step = null, string? message = null)
    {
        lock (_lock) _events.Add(new InstallEvent(type, step, message));
    }

    public bool TryStart(IEnumerable<string> ids, string home, bool repair = false)
    {
        lock (_lock)
        {
            if (Running) return false;
            Running = true;
            _events.Clear();
        }
        var steps = Catalog.Resolve(ids);
        // The first event names every step, so a progress bar knows the total from the start.
        Emit("plan", null, string.Join(",", steps.Select(s => s.Id)));
        _ = Task.Run(() => RunAsync(steps, home, repair));
        return true;
    }

    private async Task RunAsync(IReadOnlyList<Component> steps, string home, bool repair)
    {
        var failed = false;
        try
        {
            var dotnet = Probe.FindDotnet();
            if (dotnet is null)
            {
                Emit("step-fail", Catalog.CliId, "The .NET SDK was not found. Install it from https://dotnet.microsoft.com/download and run the setup again.");
                failed = true;
                return;
            }

            var env = new Dictionary<string, string> { ["YOTSUBA_HOME"] = home };
            foreach (var step in steps)
            {
                Emit("step-start", step.Id, step.Name);
                int code;
                if (step.Kind != ComponentKind.Cli)
                    code = await InstallPluginAsync(step, home, repair, env);
                else if (repair)
                {
                    // "tool update" does nothing when the version is already there, so a repair removes the tool first.
                    // A failed uninstall is fine (the tool may be missing or damaged); the install after it decides.
                    await Run(step, dotnet, ["tool", "uninstall", "-g", Catalog.CliPackage], env);
                    code = await Run(step, dotnet, ["tool", "install", "-g", Catalog.CliPackage], env);
                }
                else code = await Run(step, dotnet, ["tool", "update", "-g", Catalog.CliPackage], env);
                if (code != 0)
                {
                    Emit("step-fail", step.Id, Describe(code));
                    failed = true;
                    break; // a failed CLI install makes every plugin step meaningless
                }
                Emit("step-done", step.Id);
            }
        }
        catch (Exception e)
        {
            Emit("step-fail", null, e.Message);
            failed = true;
        }
        finally
        {
            Finished?.Invoke();
            lock (_lock) Running = false;
            Emit("done", null, failed ? "failed" : "ok");
        }
    }

    /// <summary>
    /// "plugin install" does nothing when the same version is already there, so a repair first moves the folder aside,
    /// installs again, and puts the old copy back if that fails (a dropped connection must not leave the user without it).
    /// </summary>
    private async Task<int> InstallPluginAsync(Component step, string home, bool repair, Dictionary<string, string> env)
    {
        var dir = Path.Combine(home, "plugins", step.Id);
        string? aside = null;
        if (repair && Directory.Exists(dir))
        {
            aside = dir + ".repair-bak";
            if (Directory.Exists(aside)) Directory.Delete(aside, recursive: true);
            Directory.Move(dir, aside);
            Emit("log", step.Id, "Moved the installed copy aside to download it again.");
        }
        var code = await Run(step, Probe.CliPath(), ["plugin", "install", step.Id], env);
        if (aside is null) return code;
        if (code == 0) Directory.Delete(aside, recursive: true);
        else
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
            Directory.Move(aside, dir);
            Emit("log", step.Id, "The previous copy was put back.");
        }
        return code;
    }

    private async Task<int> Run(Component step, string file, string[] args, Dictionary<string, string> env)
    {
        // Stdin is closed at once so nothing can wait for an answer nobody can type in a window-less child.
        var psi = new ProcessStartInfo(file) { RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true, CreateNoWindow = true };
        foreach (var a in args) psi.ArgumentList.Add(a);
        foreach (var (k, v) in env) psi.Environment[k] = v;
        // The CLI may live in ~/.dotnet/tools, which a GUI launch does not have on PATH.
        psi.Environment["PATH"] = Path.GetDirectoryName(Probe.CliPath()) + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
        _lastLine = "";
        Emit("log", step.Id, $"$ {Path.GetFileName(file)} {string.Join(' ', args)}");
        using var p = Process.Start(psi)!;
        p.StandardInput.Close();
        // The CLI times out its own downloads, so a step that prints nothing for this long is stuck: stop it and say so.
        var lastOutput = Environment.TickCount64;
        void Pump(StreamReader r) { for (string? l; (l = r.ReadLine()) is not null;) { lastOutput = Environment.TickCount64; if (l.Length > 0) { Emit("log", step.Id, l); if (!l.StartsWith("Exited") && !System.Text.RegularExpressions.Regex.IsMatch(l, @"^\s+.+?:\s+\d+\s?% \(")) _lastLine = l; } } }
        var pumps = Task.WhenAll(Task.Run(() => Pump(p.StandardOutput)), Task.Run(() => Pump(p.StandardError)));
        while (!pumps.IsCompleted)
        {
            await Task.WhenAny(pumps, Task.Delay(1000));
            if (Environment.TickCount64 - lastOutput > StallLimit.TotalMilliseconds && !pumps.IsCompleted)
            {
                try { p.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
                _lastLine = $"No output for {StallLimit.TotalMinutes:0} minutes: the step was stopped.";
                Emit("log", step.Id, _lastLine);
                return 124;
            }
        }
        await p.WaitForExitAsync();
        return p.ExitCode;
    }
}
