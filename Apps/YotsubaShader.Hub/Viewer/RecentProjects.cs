using System.Text.Json;

namespace YotsubaShader.Hub.Viewer;

/// <summary>A project the person opened before.</summary>
internal sealed record RecentProject(string Path, string Name, DateTime Opened, int Shaders);

/// <summary>The projects opened in the Shader Viewer, newest first, kept between launches of the Hub.</summary>
internal sealed class RecentProjects(string folder)
{
    private const int Most = 30;
    private readonly object _lock = new();
    private readonly string _file = Path.Combine(folder, "projects.json");
    private List<RecentProject>? _list;

    private List<RecentProject> List
    {
        get
        {
            if (_list is not null) return _list;
            try { _list = JsonSerializer.Deserialize<List<RecentProject>>(File.ReadAllText(_file)) ?? []; }
            catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { _list = []; }
            return _list;
        }
    }

    public object[] All() { lock (_lock) return List.Select(p => new { p.Path, p.Name, p.Opened, p.Shaders, exists = File.Exists(p.Path) }).ToArray<object>(); }

    public void Opened(string path, int shaders)
    {
        lock (_lock)
        {
            List.RemoveAll(p => ShaderScanner.PathComparer.Equals(p.Path, path));
            List.Insert(0, new(path, Path.GetFileNameWithoutExtension(path), DateTime.UtcNow, shaders));
            if (List.Count > Most) List.RemoveRange(Most, List.Count - Most);
            Save();
        }
    }

    /// <summary>Takes a project out of the list. Its settings stay, so opening it again brings them back.</summary>
    public void Forget(string path) { lock (_lock) { List.RemoveAll(p => ShaderScanner.PathComparer.Equals(p.Path, path)); Save(); } }

    private void Save() => AssetStore.Replace(_file, JsonSerializer.Serialize(List));
}
