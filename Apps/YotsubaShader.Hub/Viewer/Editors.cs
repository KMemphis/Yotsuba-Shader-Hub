using System.Diagnostics;

namespace YotsubaShader.Hub.Viewer;

/// <summary>The code editors of this computer, to open a shader at a line.</summary>
internal static class Editors
{
    /// <summary>`Program` is what runs; on macOS an .app is opened through the system, so the one already running takes the file.</summary>
    internal sealed record Editor(string Id, string Name, string Program, Func<string, int, string[]> Arguments);

    private static readonly Func<string, int, string[]> JetBrains = (path, line) => ["--line", line.ToString(), path], Code = (path, line) => ["-g", $"{path}:{line}"], Colon = (path, line) => [$"{path}:{line}"];

    private static readonly (string Id, string Name, string Command, string App, string Inside, string[] Windows, Func<string, int, string[]> Arguments)[] Known =
    [
        ("rider", "Rider", "rider", "Rider.app", "", [@"%LOCALAPPDATA%\Programs\Rider\bin\rider64.exe", @"%ProgramFiles%\JetBrains\JetBrains Rider*\bin\rider64.exe", @"%LOCALAPPDATA%\JetBrains\Toolbox\scripts\rider.cmd"], JetBrains),
        ("vscode", "VS Code", "code", "Visual Studio Code.app", "Contents/Resources/app/bin/code", [@"%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe", @"%ProgramFiles%\Microsoft VS Code\Code.exe"], Code),
        ("cursor", "Cursor", "cursor", "Cursor.app", "Contents/Resources/app/bin/cursor", [@"%LOCALAPPDATA%\Programs\cursor\Cursor.exe"], Code),
        ("vscodium", "VSCodium", "codium", "VSCodium.app", "Contents/Resources/app/bin/codium", [@"%LOCALAPPDATA%\Programs\VSCodium\VSCodium.exe", @"%ProgramFiles%\VSCodium\VSCodium.exe"], Code),
        ("visualstudio", "Visual Studio", "", "", "", [@"%ProgramFiles%\Microsoft Visual Studio\*\*\Common7\IDE\devenv.exe"], (path, _) => ["/Edit", path]),
        ("zed", "Zed", "zed", "Zed.app", "Contents/MacOS/cli", [@"%LOCALAPPDATA%\Programs\Zed\Zed.exe"], Colon),
        ("sublime", "Sublime Text", "subl", "Sublime Text.app", "Contents/SharedSupport/bin/subl", [@"%ProgramFiles%\Sublime Text\subl.exe"], Colon),
    ];

    public static Editor[] Installed() => Known.SelectMany(k => Find(k.Command, k.App, k.Inside, k.Windows) is { } program ? [new Editor(k.Id, k.Name, program, k.Arguments)] : Array.Empty<Editor>()).ToArray();

    private static string? Find(string command, string app, string inside, string[] windows)
    {
        if (OperatingSystem.IsWindows()) return windows.SelectMany(w => Expand(Environment.ExpandEnvironmentVariables(w))).LastOrDefault();
        if (OperatingSystem.IsMacOS())
        {
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            foreach (string folder in new[] { "/Applications", Path.Combine(home, "Applications") })
                if (app.Length > 0 && Path.Combine(folder, app) is var bundle && Directory.Exists(bundle))
                    return inside.Length == 0 ? bundle : File.Exists(Path.Combine(bundle, inside)) ? Path.Combine(bundle, inside) : null;
        }
        return command.Length == 0 ? null : (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator).Append("/usr/local/bin").Append("/snap/bin")
            .Where(d => d.Length > 0).Select(d => Path.Combine(d, command)).FirstOrDefault(File.Exists);
    }

    /// <summary>The files that a path with * in its folders stands for, in order of name.</summary>
    private static IEnumerable<string> Expand(string pattern)
    {
        string[] parts = pattern.Split('\\');
        IEnumerable<string> found = [parts[0] + "\\"];
        foreach (string part in parts[1..^1])
            found = found.SelectMany(f => part.Contains('*') ? Directory.Exists(f) ? Directory.GetDirectories(f, part).Order(StringComparer.OrdinalIgnoreCase) : [] : (IEnumerable<string>)[Path.Combine(f, part)]);
        return found.Select(f => Path.Combine(f, parts[^1])).Where(File.Exists);
    }

    public static void Open(Editor? editor, string path, int line)
    {
        // Without a known editor, the program that the system uses for C# files.
        if (editor is null) { using Process? _ = Process.Start(new ProcessStartInfo(path) { UseShellExecute = true }); return; }
        bool bundle = editor.Program.EndsWith(".app", StringComparison.Ordinal);
        var start = new ProcessStartInfo(bundle ? "open" : editor.Program) { UseShellExecute = false, CreateNoWindow = true };
        foreach (string a in bundle ? ["-na", editor.Program, "--args", .. editor.Arguments(path, line)] : editor.Arguments(path, line)) start.ArgumentList.Add(a);
        using Process? p = Process.Start(start);
    }
}
