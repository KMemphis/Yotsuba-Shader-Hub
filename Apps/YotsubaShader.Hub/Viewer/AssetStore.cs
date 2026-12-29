using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace YotsubaShader.Hub.Viewer;

internal sealed record Asset(string Id, string Name);

/// <summary>
/// The images and models the person chose, by id, so the page can only read those files. Also keeps the layout of the
/// preview and the thumbnails of the shaders. Everything lives in the Hub's data folder, never in the project.
/// </summary>
internal sealed class AssetStore : IDisposable
{
    private readonly string _folder;
    private readonly ConcurrentDictionary<string, string> _paths;
    private readonly ConcurrentDictionary<string, FileSystemWatcher> _watchers = new();
    private readonly object _write = new();

    /// <summary>A chosen file was saved again by another program.</summary>
    public event Action<string>? Changed;

    public AssetStore(string folder)
    {
        _folder = folder;
        Directory.CreateDirectory(Path.Combine(folder, "files"));
        Directory.CreateDirectory(Path.Combine(folder, "thumbs"));
        try { _paths = new(JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(Registry)) ?? []); }
        catch (Exception e) when (e is IOException or JsonException) { _paths = new(); }
        foreach ((string id, string path) in _paths) Watch(id, path);
    }

    private string Registry => Path.Combine(_folder, "assets.json");
    public string State => Path.Combine(_folder, "state.json");

    public Asset Register(string path)
    {
        string id = Hash(path);
        if (_paths.TryAdd(id, path)) { lock (_write) Replace(Registry, JsonSerializer.Serialize(_paths)); Watch(id, path); }
        return new(id, Path.GetFileName(path));
    }

    /// <summary>A file that arrived through the page (dropped, or chosen in a normal browser) is copied to the Hub's folder.</summary>
    public async Task<Asset> SaveAsync(string name, Stream body)
    {
        name = Path.GetFileName(name);
        string folder = Path.Combine(_folder, "files", Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(folder);
        string path = Path.Combine(folder, name);
        await using (FileStream f = File.Create(path)) await body.CopyToAsync(f);
        return Register(path);
    }

    public string? PathOf(string id) => _paths.GetValueOrDefault(id);

    public void WriteState(string text) { lock (_write) Replace(State, text); }

    public string ThumbPath(string id) => Path.Combine(_folder, "thumbs", Hash(id) + ".webp");

    /// <summary>Hash of the id to the time of its thumbnail, so the page knows which ones exist.</summary>
    public Dictionary<string, long> Thumbs() => Directory.EnumerateFiles(Path.Combine(_folder, "thumbs"), "*.webp")
        .ToDictionary(f => Path.GetFileNameWithoutExtension(f), f => File.GetLastWriteTimeUtc(f).Ticks);

    /// <summary>The image of a card is older than the code, so it has to be drawn again.</summary>
    public bool IsOld(string id, string source) => File.Exists(ThumbPath(id)) && File.Exists(source) && File.GetLastWriteTimeUtc(ThumbPath(id)) < File.GetLastWriteTimeUtc(source);

    private void Watch(string id, string path)
    {
        try
        {
            if (!File.Exists(path)) return;
            var w = new FileSystemWatcher(Path.GetDirectoryName(path)!, Path.GetFileName(path));
            w.Changed += (_, _) => Changed?.Invoke(id);
            w.Created += (_, _) => Changed?.Invoke(id);
            w.Renamed += (_, _) => Changed?.Invoke(id);
            w.EnableRaisingEvents = true;
            _watchers[id] = w;
        }
        catch (Exception e) when (e is IOException or ArgumentException) { }
    }

    public void Dispose() { foreach (FileSystemWatcher w in _watchers.Values) w.Dispose(); _watchers.Clear(); }

    public static void Replace(string file, string text)
    {
        File.WriteAllText(file + ".tmp", text);
        File.Move(file + ".tmp", file, overwrite: true);
    }

    public static string Hash(string text) => Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(text)))[..16].ToLowerInvariant();

    public static string Mime(string path) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".png" => "image/png", ".jpg" or ".jpeg" => "image/jpeg", ".webp" => "image/webp", ".gif" => "image/gif",
        ".bmp" => "image/bmp", ".avif" => "image/avif", ".svg" => "image/svg+xml", _ => "application/octet-stream",
    };
}
