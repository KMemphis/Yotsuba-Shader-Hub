using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;

namespace YotsubaShader.Hub.Viewer;

/// <summary>
/// Where images, videos and shaders are exported: one folder for what is made to be shown, and one for each project,
/// usually inside a game. The page can only ask for the system's folder dialog; it never says a path.
/// </summary>
internal sealed class ExportFolder(string data)
{
    public const string Media = "media";
    private readonly string _file = Path.Combine(data, "folders.json");
    private readonly object _lock = new();
    private readonly ConcurrentDictionary<string, byte> _written = new(ShaderScanner.PathComparer);
    private Dictionary<string, string>? _folders;

    private Dictionary<string, string> Folders
    {
        get
        {
            if (_folders is not null) return _folders;
            try { _folders = JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(_file)) ?? []; }
            catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { _folders = []; }
            return _folders;
        }
    }

    /// <summary>`key` is <see cref="Media"/> or the path of a project.</summary>
    public string Of(string key)
    {
        lock (_lock)
        {
            if (Folders.TryGetValue(key, out string? chosen)) return chosen;
            string media = Folders.GetValueOrDefault(Media) ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyPictures) is { Length: > 0 } p ? p : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Yotsuba Shader Hub");
            return key == Media ? media : Path.Combine(media, "Shaders");
        }
    }

    public void Choose(string key, string folder) { lock (_lock) { Folders[key] = folder; AssetStore.Replace(_file, JsonSerializer.Serialize(Folders)); } }

    /// <summary>A path in the folder that does not take the place of a file that is already there.</summary>
    public string Free(string key, string name)
    {
        string folder = Of(key), clean = string.Concat(Path.GetFileName(name).Select(c => Path.GetInvalidFileNameChars().Contains(c) || c == ':' ? '-' : c)), stem = Path.GetFileNameWithoutExtension(clean), extension = Path.GetExtension(clean);
        Directory.CreateDirectory(folder);
        string path = Path.Combine(folder, clean);
        for (int i = 2; File.Exists(path); i++) path = Path.Combine(folder, $"{stem} {i}{extension}");
        _written[path] = 0;
        return path;
    }

    public void Wrote(string path) => _written[path] = 0;

    /// <summary>Shows a file that was exported before in the system's file browser.</summary>
    public bool Reveal(string path)
    {
        if (!_written.ContainsKey(path) || !File.Exists(path)) return false;
        ProcessStartInfo start = OperatingSystem.IsMacOS() ? new("open") { ArgumentList = { "-R", path } }
            : OperatingSystem.IsWindows() ? new("explorer.exe") { Arguments = $"/select,\"{path}\"" }
            : new("xdg-open") { ArgumentList = { Path.GetDirectoryName(path)! } };
        start.UseShellExecute = false;
        using Process? p = Process.Start(start);
        return p is not null;
    }
}
