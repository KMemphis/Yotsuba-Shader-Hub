using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Channels;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Routing;

namespace YotsubaShader.Hub.Viewer;

/// <summary>The Shader Viewer: opens a .csproj, lists its shaders and compiles the ones on screen.</summary>
internal static class ViewerApi
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };

    public static void Map(RouteGroupBuilder hub, HostWindow window)
    {
        string data = Path.Combine(HubData.Dir, "viewer");
        Directory.CreateDirectory(data);
        var recent = new RecentProjects(data);
        var models = new RecentFiles(data, "models.json");
        var environments = new RecentFiles(data, "environments.json");
        var folders = new ExportFolder(data);
        string editorFile = Path.Combine(data, "editor.txt");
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

        api.MapPost("/pick", async (PickFile r) => await window.AskAsync(r.Kind) switch
        {
            { } path when File.Exists(path) => r.Kind == "project" ? Results.Json(new { path }, Json) : With(s =>
            {
                if (r.Kind == "environment") environments.Used(path);
                return Results.Json(s.Assets.Register(path), Json);
            }),
            _ => Results.NoContent(),
        });
        api.MapPost("/upload", async (HttpRequest request, string name) => open is { } s ? Results.Json(await s.Assets.SaveAsync(name, request.Body), Json) : Results.NotFound())
            .WithMetadata(new RequestSizeLimitAttribute(1L << 30));
        api.MapGet("/asset/{id}", (string id) => With(s => s.Assets.PathOf(id) is { } p && File.Exists(p) ? Results.File(p, AssetStore.Mime(p)) : Results.NotFound()));
        // The models and the environments used before in any project. Only those of the list can be asked for, and one whose file is gone leaves it.
        foreach ((string name, RecentFiles list) in new[] { ("models", models), ("environments", environments) })
        {
            api.MapGet("/" + name, () => Results.Json(list.All(), Json));
            api.MapPost("/" + name + "/{id}", (string id) => With(s =>
            {
                if (list.PathOf(id) is { } p && File.Exists(p)) { list.Used(p); return Results.Json(s.Assets.Register(p), Json); }
                list.Forget(id);
                return Results.NotFound();
            }));
        }
        api.MapGet("/model/{id}", (string id) => With(s =>
        {
            if (s.Assets.PathOf(id) is not { } p || !File.Exists(p)) return Results.Json(new { error = "The model file is no longer there." }, statusCode: 404);
            try
            {
                var bytes = new MemoryStream();
                ModelFile.Load(p).Write(bytes);
                models.Used(p);
                return Results.Bytes(bytes.GetBuffer().AsMemory(0, (int)bytes.Length), "application/octet-stream");
            }
            catch (Exception e) { return Results.Json(new { error = "Could not read the model: " + e.Message }, statusCode: 422); }
        }));
        api.MapGet("/model/{id}/animation/{index:int}", (string id, int index) => With(s =>
        {
            if (s.Assets.PathOf(id) is not { } p || !File.Exists(p)) return Results.Json(new { error = "The model file is no longer there." }, statusCode: 404);
            try
            {
                var bytes = new MemoryStream();
                ModelFile.WriteClip(p, index, bytes);
                return Results.Bytes(bytes.GetBuffer().AsMemory(0, (int)bytes.Length), "application/octet-stream");
            }
            catch (Exception e) { return Results.Json(new { error = "Could not read the animation: " + e.Message }, statusCode: 422); }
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

        // ---- What leaves the viewer ----
        api.MapGet("/exports", () => With(s => Results.Json(new { media = folders.Of(ExportFolder.Media), shaders = folders.Of(s.Path), choose = window.Folder is not null }, Json)));
        api.MapPost("/exports/folder", async (PickFile r) =>
        {
            if (open is not { } s) return Results.NotFound();
            string key = r.Kind == ExportFolder.Media ? ExportFolder.Media : s.Path;
            if (window.Folder is null || await window.Folder(key == ExportFolder.Media ? "Where to save images and videos" : "Where to save the exported shaders", folders.Of(key)) is not { } chosen) return Results.NoContent();
            folders.Choose(key, chosen);
            return Results.Json(new { folder = chosen }, Json);
        });
        api.MapPost("/exports/media", async (HttpRequest request, string name) =>
        {
            if (Path.GetExtension(name).ToLowerInvariant() is not (".png" or ".gif" or ".mp4")) return Results.BadRequest();
            try
            {
                string path = folders.Free(ExportFolder.Media, name);
                await using (FileStream f = File.Create(path)) await request.Body.CopyToAsync(f);
                return Results.Json(new { path, name = Path.GetFileName(path) }, Json);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return Results.Json(new { error = "Could not save the file: " + e.Message }, statusCode: 422); }
        }).WithMetadata(new RequestSizeLimitAttribute(4L << 30));
        api.MapPost("/exports/reveal", (OpenFile r) => folders.Reveal(r.Path) ? Results.NoContent() : Results.NotFound());

        api.MapGet("/engines", () => Results.Json(new[] { "monogame", "kni", "fna", "godot" }.ToDictionary(n => n, EngineExport.HasPlugin), Json));
        api.MapPost("/engines", async (EngineRequest r, CancellationToken token) =>
        {
            if (open is not { } s) return Results.NotFound();
            try
            {
                (string folder, string[] files, string[] skipped) = await s.ExportAsync(r, folders.Of(s.Path), token);
                foreach (string f in files) folders.Wrote(Path.Combine(folder, f));
                return Results.Json(new { folder, files, skipped, path = Path.Combine(folder, files[0]) }, Json);
            }
            catch (Exception e) when (e is not OperationCanceledException) { return Results.Json(new { error = e.Message }, statusCode: 422); }
        });

        // ---- The person's editor ----
        api.MapGet("/editors", () =>
        {
            Editors.Editor[] all = Editors.Installed();
            string? chosen = File.Exists(editorFile) ? File.ReadAllText(editorFile) : null;
            return Results.Json(new { editors = all.Select(e => new { e.Id, e.Name }), chosen = all.FirstOrDefault(e => e.Id == chosen)?.Id ?? all.FirstOrDefault()?.Id }, Json);
        });
        api.MapPost("/editors/open", (OpenFile r) => With(s =>
        {
            if (!s.Has(r.Path)) return Results.Json(new { error = "That file is not part of the project." }, statusCode: 404);
            Editors.Editor[] all = Editors.Installed();
            Editors.Editor? editor = all.FirstOrDefault(e => e.Id == r.Editor) ?? all.FirstOrDefault();
            try
            {
                Editors.Open(editor, r.Path, Math.Max(1, r.Line));
                if (editor is not null && editor.Id == r.Editor) AssetStore.Replace(editorFile, editor.Id);
                return Results.NoContent();
            }
            catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException) { return Results.Json(new { error = "Could not open the editor: " + e.Message }, statusCode: 422); }
        }));
        // False when there is no window of the Hub, and then the page asks the browser.
        api.MapPost("/fullscreen", (FullScreen r) => { window.FullScreen?.Invoke(r.On); return Results.Json(new { done = window.FullScreen is not null }, Json); });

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
    private sealed record OpenFile(string Path, int Line = 1, string? Editor = null);
    private sealed record FullScreen(bool On);
}
