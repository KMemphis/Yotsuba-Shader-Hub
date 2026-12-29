using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Channels;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Routing;

namespace YotsubaShader.Hub.Viewer;

/// <summary>Opens the system's own file dialog; the Hub's window sets it once it exists.</summary>
internal sealed class FileDialog
{
    public Func<string, (string Name, string[] Extensions), Task<string?>>? Open { get; set; }

    public Task<string?> AskAsync(string kind) => Open is null ? Task.FromResult<string?>(null) : kind switch
    {
        "project" => Open("Open a C# project", ("C# project", ["csproj"])),
        "model" => Open("Choose a 3D model", ("3D models", ["glb", "gltf", "obj"])),
        _ => Open("Choose an image", ("Images", ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"])),
    };
}

/// <summary>The Shader Viewer: opens a .csproj, lists its shaders and compiles the ones on screen.</summary>
internal static class ViewerApi
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };

    public static void Map(RouteGroupBuilder hub, FileDialog dialog)
    {
        string data = Path.Combine(HubData.Dir, "viewer");
        Directory.CreateDirectory(data);
        var recent = new RecentProjects(data);
        var listeners = new ConcurrentDictionary<Guid, Channel<string>>();
        var change = new object();
        ViewerSession? open = null;
        void Send(object message) { string text = JsonSerializer.Serialize(message, Json); foreach (var l in listeners.Values) l.Writer.TryWrite(text); }

        var api = hub.MapGroup("/viewer");
        // Everything but the list of projects needs one that is open.
        IResult With(Func<ViewerSession, IResult> then) => open is { } s ? then(s) : Results.Json(new { error = "No project is open." }, statusCode: 409);
        object Index(ViewerSession s) => new { s.Path, name = Path.GetFileNameWithoutExtension(s.Path), s.Loading, s.Problem, thumbs = s.Assets.Thumbs(), s.Shaders };

        api.MapGet("/projects", () => Results.Json(new { open = open?.Path, projects = recent.All() }, Json));
        api.MapDelete("/projects", (string path) => { recent.Forget(path); return Results.NoContent(); });
        api.MapPost("/projects/open", (OpenProject r) =>
        {
            if (!Path.IsPathRooted(r.Path) || !r.Path.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase)) return Results.Json(new { error = "Choose a .csproj file." }, statusCode: 400);
            string path = Path.GetFullPath(r.Path);
            if (!File.Exists(path)) return Results.Json(new { error = $"{Path.GetFileName(path)} is no longer in {Path.GetDirectoryName(path)}." }, statusCode: 404);
            lock (change)
            {
                if (open is null || !ShaderScanner.PathComparer.Equals(open.Path, path))
                {
                    open?.Dispose();
                    open = null;
                    open = new ViewerSession(path, data, Send);
                }
                recent.Opened(path, open.Shaders.Length);
                return Results.Json(Index(open), Json);
            }
        });
        api.MapGet("/index", () => With(s =>
        {
            foreach (ShaderEntry e in s.Shaders) if (s.Assets.IsOld(e.Id, e.Path)) File.Delete(s.Assets.ThumbPath(e.Id));
            return Results.Json(Index(s), Json);
        }));
        api.MapPost("/restore", async (CancellationToken token) => open is { } s ? Results.Json(new { error = await s.RestoreAsync(token) }, Json) : Results.NotFound());
        api.MapPost("/compile", async (CompileShader r, CancellationToken token) => open is { } s ? Results.Json(await s.CompileAsync(r.Id, token), Json) : Results.NotFound());

        api.MapPost("/pick", async (PickFile r) => await dialog.AskAsync(r.Kind) switch
        {
            { } path when File.Exists(path) => r.Kind == "project" ? Results.Json(new { path }, Json) : With(s => Results.Json(s.Assets.Register(path), Json)),
            _ => Results.NoContent(),
        });
        api.MapPost("/upload", async (HttpRequest request, string name) => open is { } s ? Results.Json(await s.Assets.SaveAsync(name, request.Body), Json) : Results.NotFound())
            .WithMetadata(new RequestSizeLimitAttribute(1L << 30));
        api.MapGet("/asset/{id}", (string id) => With(s => s.Assets.PathOf(id) is { } p && File.Exists(p) ? Results.File(p, AssetStore.Mime(p)) : Results.NotFound()));
        api.MapGet("/model/{id}", (string id) => With(s =>
        {
            if (s.Assets.PathOf(id) is not { } p || !File.Exists(p)) return Results.Json(new { error = "The model file is no longer there." }, statusCode: 404);
            try
            {
                var bytes = new MemoryStream();
                ModelFile.Load(p).Write(bytes);
                return Results.Bytes(bytes.GetBuffer().AsMemory(0, (int)bytes.Length), "application/octet-stream");
            }
            catch (Exception e) { return Results.Json(new { error = "Could not read the model: " + e.Message }, statusCode: 422); }
        }));
        api.MapGet("/model/{id}/image/{index:int}", (string id, int index) => With(s =>
        {
            if (s.Assets.PathOf(id) is not { } p || !File.Exists(p)) return Results.NotFound();
            try { (byte[] bytes, string mime) = ModelFile.Image(p, index); return Results.Bytes(bytes, mime); }
            catch (Exception e) { return Results.Json(new { error = e.Message }, statusCode: 422); }
        }));

        api.MapGet("/state", () => With(s => Results.Text(File.Exists(s.Assets.State) ? File.ReadAllText(s.Assets.State) : "{}", "application/json")));
        // The page names the project, so a save that was on its way when another one opened does not land there.
        api.MapPut("/state", async (HttpRequest request, string project) =>
        {
            using var reader = new StreamReader(request.Body);
            string text = await reader.ReadToEndAsync();
            try { using var _ = JsonDocument.Parse(text); } catch (JsonException) { return Results.BadRequest(); }
            if (open is not { } s || s.Path != project) return Results.Conflict();
            s.Assets.WriteState(text);
            return Results.NoContent();
        });
        api.MapGet("/thumb", (string id) => With(s => s.Assets.ThumbPath(id) is var p && File.Exists(p) ? Results.File(p, "image/webp") : Results.NotFound()));
        api.MapPut("/thumb", async (HttpRequest request, string id) =>
        {
            if (open is not { } s) return Results.NotFound();
            await using FileStream f = File.Create(s.Assets.ThumbPath(id));
            await request.Body.CopyToAsync(f);
            return Results.NoContent();
        });

        api.MapGet("/events", async (HttpContext http) =>
        {
            http.Response.ContentType = "text/event-stream";
            http.Response.Headers.CacheControl = "no-cache";
            var id = Guid.NewGuid();
            var channel = listeners[id] = Channel.CreateUnbounded<string>();
            try
            {
                await http.Response.WriteAsync(": hello\n\n", http.RequestAborted);
                await http.Response.Body.FlushAsync(http.RequestAborted);
                await foreach (string text in channel.Reader.ReadAllAsync(http.RequestAborted))
                {
                    await http.Response.WriteAsync($"data: {text}\n\n", http.RequestAborted);
                    await http.Response.Body.FlushAsync(http.RequestAborted);
                }
            }
            catch (OperationCanceledException) { }
            finally { listeners.TryRemove(id, out _); }
        });
    }

    private sealed record OpenProject(string Path);
    private sealed record CompileShader(string Id);
    private sealed record PickFile(string Kind);
}
