namespace YotsubaShader.Hub.Viewer;

/// <summary>What only the Hub's own window can do. It sets each part once it exists; without a window they do nothing.</summary>
internal sealed class HostWindow
{
    public Func<string, (string Name, string[] Extensions), Task<string?>>? Open { get; set; }
    public Func<string, string, Task<string?>>? Folder { get; set; }
    public Action<bool>? FullScreen { get; set; }

    public Task<string?> AskAsync(string kind) => Open is null ? Task.FromResult<string?>(null) : kind switch
    {
        "project" => Open("Open a C# project", ("C# project", ["csproj"])),
        "model" => Open("Choose a 3D model", ("3D models", ["glb", "gltf", "obj"])),
        "environment" => Open("Choose an HDRI environment", ("HDRI environments", ["hdr"])),
        "music" => Open("Choose a song", ("Music", ["mp3", "m4a", "aac", "wav", "flac", "ogg"])),
        _ => Open("Choose an image", ("Images", ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"])),
    };
}
