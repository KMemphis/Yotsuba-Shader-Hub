using System.Text.Json;

namespace YotsubaShader.Hub.Viewer;

/// <summary>
/// The 3D models, or the environments, used in any project: newest first, kept between launches of the Hub. They are in a
/// file because the address of the page changes in every launch, and with it the storage the browser would give it.
/// </summary>
internal sealed class RecentFiles(string folder, string file)
{
    private const int Most = 50;
    private readonly object _lock = new();
    private readonly string _file = Path.Combine(folder, file);
    private List<string>? _list;

    private List<string> List
    {
        get
        {
            if (_list is not null) return _list;
            try { _list = JsonSerializer.Deserialize<List<string>>(File.ReadAllText(_file)) ?? []; }
            catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { _list = []; }
            return _list;
        }
    }

    /// <summary>The page only sees the id, the name and the folder that tells two files with the same name apart.</summary>
    public object[] All() { lock (_lock) return List.Select(p => new { id = AssetStore.Hash(p), name = Path.GetFileName(p), folder = p.StartsWith(folder, StringComparison.Ordinal) ? "copy in the Hub" : Path.GetFileName(Path.GetDirectoryName(p)) }).ToArray<object>(); }

    public string? PathOf(string id) { lock (_lock) return List.Find(p => AssetStore.Hash(p) == id); }

    public void Used(string path)
    {
        lock (_lock)
        {
            if (List.Count > 0 && List[0] == path) return;
            List.RemoveAll(p => ShaderScanner.PathComparer.Equals(p, path));
            List.Insert(0, path);
            if (List.Count > Most) List.RemoveRange(Most, List.Count - Most);
            Save();
        }
    }

    public void Forget(string id) { lock (_lock) if (List.RemoveAll(p => AssetStore.Hash(p) == id) > 0) Save(); }

    private void Save() => AssetStore.Replace(_file, JsonSerializer.Serialize(List));
}
