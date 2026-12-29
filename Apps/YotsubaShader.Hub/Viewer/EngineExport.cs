using System.Globalization;
using System.Runtime.InteropServices;
using System.Runtime.Loader;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using YotsubaShader.Extensions;
using YotsubaShader.Hub.Setup;
using YotsubaShader.IR.Intermediate;
using YotsubaShader.IR.Intermediate.Slot;
using YotsubaShader.IR.Intermediate.Slot.Types;
using YotsubaShader.IR.Intermediate.Types;

namespace YotsubaShader.Hub.Viewer;

/// <summary>One uniform as the viewer has it: by hand, or filled by itself (`Auto`: time, the camera...).</summary>
internal sealed record EngineUniform(string Global, string Path, string Type, double[]? Value, string? Auto, double? Min, double? Max, bool Color);
/// <summary>A vertex input: what it is called in the shader and the data of the model it is linked to (POSITION, NORMAL...).</summary>
internal sealed record EngineInput(string Label, string Source);
internal sealed record EngineTexture(string Name, string? Asset, string Filter, string Wrap, bool Sampler = false);
internal sealed record EngineRequest(string Id, string Engine, uint Option, EngineUniform[] Uniforms, EngineInput[] Inputs, EngineTexture[] Textures, bool RowVectors, string Blend, string Cull, bool Depth);

/// <summary>
/// Writes a shader in the format of a game engine, with the values of the viewer and with the time, the camera and the
/// vertex data linked to what each engine gives. The engine plugins of the yotsuba CLI do the translation.
/// </summary>
internal static partial class EngineExport
{
    internal sealed record Output(string Name, byte[] Bytes);

    private static string N(double v) => v == Math.Floor(v) && Math.Abs(v) < 1e9 ? v.ToString("0.0", CultureInfo.InvariantCulture) : v.ToString("0.######", CultureInfo.InvariantCulture);
    private static string List(IEnumerable<double> v) => string.Join(", ", v.Select(N));

    /// <summary>`engine` is a plugin, `unity`, or `source` for the shader in each graphics language.</summary>
    /// <param name="skipped">What could not be compiled, when the rest is exported anyway.</param>
    public static Output[] Write(CompiledCode code, EngineRequest r, IReadOnlyDictionary<string, string> textures, List<string> skipped)
    {
        string name = code.CSharpFullClassName.Split('.')[^1];
        Function[] stages = code.Reflection.IntermediateLanguage.Functions.Where(f => f.Stage != Stage.None).ToArray();
        if (r.Engine == "source") return Source(code, name, stages, r);
        if (r.Engine == "unity" && stages.Any(f => f.Stage == Stage.Compute) && stages.All(f => f.Stage != Stage.Fragment))
            return [Text(name + ".compute", $"#pragma kernel {stages.First(f => f.Stage == Stage.Compute).HumanName}\n" + Registers().Replace(code.ToHlsl(Stage.Compute), ""))];
        if (stages.All(f => f.Stage != Stage.Fragment)) throw new NotSupportedException("This shader does not draw: it has no fragment stage.");
        if (stages.All(f => f.Stage != Stage.Vertex)) throw new NotSupportedException("This shader has no vertex stage, and engines need one. Add a method with [ShaderStage(Stage.Vertex)] that writes the position.");
        CompiledCode linked = Link(code, r);
        return r.Engine switch
        {
            "unity" => [Text(name + ".shader", Unity(linked, name, r))],
            "godot" => Godot(linked, name, r, textures),
            "monogame" => MonoGame(linked, name, r, skipped),
            "kni" => [new(name + ".knifx", Compile(linked, "kni", 0)), Text(name + "Values.cs", Xna(name, r))],
            "fna" => [new(name + ".fxb", Compile(linked, "fna", 0)), Text(name + "Values.cs", Xna(name, r))],
            _ => throw new NotSupportedException("The Hub does not know this engine."),
        };
    }

    /// <summary>The platforms of MonoGame, each with the option of its plugin. A compiled effect only works in its own.</summary>
    private static readonly (string Folder, uint Option)[] Platforms = [("DesktopGL", 0), ("WindowsDX", 1), ("DirectX12", 2), ("DesktopVK", 3), ("iOS", 4), ("Android", 5)];

    private static Output[] MonoGame(CompiledCode code, string name, EngineRequest r, List<string> skipped)
    {
        var files = new List<Output>();
        foreach ((string folder, uint option) in Platforms)
            try { files.Add(new($"{folder}/{name}.mgfx", Compile(code, "monogame", option))); }
            catch (Exception e) when (e is not FileNotFoundException) { skipped.Add($"{folder}: {e.Message}"); }
        if (files.Count == 0) throw new NotSupportedException("No platform of MonoGame could compile this shader.\n" + string.Join("\n", skipped));
        files.Add(Text(name + "Values.cs", Xna(name, r)));
        return [.. files];
    }

    private static Output Text(string name, string text) => new(name, new UTF8Encoding(false).GetBytes(text.ReplaceLineEndings("\n")));

    private static Output[] Source(CompiledCode code, string name, Function[] stages, EngineRequest r)
    {
        var files = new List<Output> { new(name + ".spv", code.SpirV), Text(name + ".wgsl", Naga.ToWgsl(code.SpirV)) };
        foreach (Stage s in stages.Select(f => f.Stage).Distinct())
        {
            files.Add(Text($"{name}.{s}.hlsl", code.ToHlsl(s)));
            files.Add(Text($"{name}.{s}.glsl", code.ToGlsl(s)));
            files.Add(Text($"{name}.{s}.metal", code.ToMsl(s)));
        }
        files.Add(Text(name + ".values.json", JsonSerializer.Serialize(r.Uniforms.ToDictionary(u => u.Global + (u.Path.Length > 0 ? "." + u.Path : ""), u => (object?)u.Auto ?? u.Value), new JsonSerializerOptions { WriteIndented = true })));
        return files.ToArray();
    }

    // ---- What the engine puts in each vertex input ----

    private static readonly Dictionary<string, (string Semantic, VertexUsage Usage, int Index)> Data = new()
    {
        ["POSITION"] = ("POSITION", VertexUsage.Position, 0), ["NORMAL"] = ("NORMAL", VertexUsage.Normal, 0), ["TANGENT"] = ("TANGENT", VertexUsage.Tangent, 0), ["BITANGENT"] = ("BINORMAL", VertexUsage.Binormal, 0),
        ["TEXCOORD_0"] = ("TEXCOORD0", VertexUsage.TextureCoordinate, 0), ["TEXCOORD_1"] = ("TEXCOORD1", VertexUsage.TextureCoordinate, 1), ["TEXCOORD_2"] = ("TEXCOORD2", VertexUsage.TextureCoordinate, 2),
        ["COLOR_0"] = ("COLOR0", VertexUsage.Color, 0), ["JOINTS_0"] = ("BLENDINDICES0", VertexUsage.BlendIndices, 0), ["WEIGHTS_0"] = ("BLENDWEIGHT0", VertexUsage.BlendWeight, 0),
    };

    /// <summary>Words of the .fx language, which cannot be the name of a method there.</summary>
    [GeneratedRegex("^(vertexshader|pixelshader|geometryshader|technique|pass|compile|texture|sampler|string)$", RegexOptions.IgnoreCase)] private static partial Regex Reserved();
    [GeneratedRegex(@"\s*:\s*register\s*\([^)]*\)")] private static partial Regex Registers();

    /// <summary>
    /// A shader that numbers its inputs ([location(0)]...) does not say which one is the position. The viewer knows, so its
    /// links become the vertex semantics that every engine looks for.
    /// </summary>
    private static CompiledCode Link(CompiledCode code, EngineRequest r)
    {
        var semantics = new Dictionary<string, string>();
        var names = new Dictionary<string, string>();
        int spare = 3;
        Storage Slot(Storage s, string? parent)
        {
            string label = parent is null ? s.HumanName : parent + "." + s.HumanName;
            if (s is CustomStruct of) return of with { Properties = of.Properties.Select(p => Slot(p, label)).ToArray() };
            if (s.Slot is null or BuiltInSlot) return s;
            (string Semantic, VertexUsage Usage, int Index) to = (r.Inputs.FirstOrDefault(i => i.Label == label) ?? r.Inputs.FirstOrDefault(i => i.Label == s.HumanName)) is { } i && Data.TryGetValue(i.Source, out var known) ? known : ($"TEXCOORD{spare}", VertexUsage.TextureCoordinate, spare++);
            semantics[label.Replace('.', '_')] = to.Semantic;
            return s with { Slot = new VertexSlot(new VertexSemantic(to.Usage, to.Index)) };
        }
        Shader il = code.Reflection.IntermediateLanguage;
        Function[] functions = il.Functions.Select(f =>
        {
            if (f.Stage == Stage.None) return f;
            if (Reserved().IsMatch(f.HumanName)) names[f.HumanName] = f.HumanName + "Main";
            return f with { HumanName = names.GetValueOrDefault(f.HumanName, f.HumanName), Inputs = f.Stage == Stage.Vertex ? f.Inputs.Select(i => Slot(i, null)).ToArray() : f.Inputs };
        }).ToArray();
        byte[] full = (byte[])typeof(CompiledCode).GetProperty("FullSpirV", BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public)!.GetValue(code)!;
        return new CompiledCode(new ShaderReflection(il with { Functions = functions }), Retag(full, semantics, names), code.SpirVAs, code.CSharpFullClassName);
    }

    /// <summary>Writes the semantics and the names of the entry points in the SPIR-V module, from which the HLSL and the GLSL come.</summary>
    private static byte[] Retag(byte[] spirv, Dictionary<string, string> semantics, Dictionary<string, string> entries)
    {
        uint[] words = MemoryMarshal.Cast<byte, uint>(spirv).ToArray();
        static string Read(ReadOnlySpan<uint> w) { ReadOnlySpan<byte> b = MemoryMarshal.AsBytes(w); return Encoding.UTF8.GetString(b[..b.IndexOf((byte)0)]); }
        static uint[] Pack(string s) { byte[] b = new byte[(Encoding.UTF8.GetByteCount(s) / 4 + 1) * 4]; Encoding.UTF8.GetBytes(s, b); return MemoryMarshal.Cast<byte, uint>(b).ToArray(); }
        static uint[] Op(uint code, params uint[] rest) => [(uint)(rest.Length + 1) << 16 | code, .. rest];
        const uint Name = 5, EntryPoint = 15, DecorateString = 5632, UserSemantic = 5635;

        var ids = new Dictionary<uint, string>();
        // Only those of the vertex stage: the fragment stage often gives its inputs the same names.
        var inputs = new HashSet<uint>(); var vertex = new HashSet<uint>();
        for (int at = 5; at < words.Length; at += (int)(words[at] >> 16))
        {
            uint op = words[at] & 0xFFFF; int n = (int)(words[at] >> 16);
            if (op == EntryPoint && words[at + 1] == 0) vertex.UnionWith(words[(at + 3)..(at + n)]);
            if (op == Name) ids[words[at + 1]] = Read(words.AsSpan(at + 2, n - 2));
            else if (op == 59 && words[at + 3] == 1) inputs.Add(words[at + 2]);
        }
        inputs.IntersectWith(vertex);
        var output = new List<uint>(words[..5]);
        bool written = false;
        for (int at = 5; at < words.Length;)
        {
            uint op = words[at] & 0xFFFF; int n = (int)(words[at] >> 16);
            ReadOnlySpan<uint> all = words.AsSpan(at, n);
            // The types come right after the decorations, and there the new ones go.
            if (!written && op is >= 19 and <= 39)
            {
                written = true;
                foreach (uint id in inputs) if (ids.TryGetValue(id, out string? s) && semantics.TryGetValue(s, out string? semantic)) output.AddRange(Op(DecorateString, [id, UserSemantic, .. Pack(semantic)]));
            }
            if (op == EntryPoint)
            {
                string old = Read(all[3..]);
                output.AddRange(entries.TryGetValue(old, out string? now) ? Op(EntryPoint, [words[at + 1], words[at + 2], .. Pack(now), .. words[(at + 3 + Pack(old).Length)..(at + n)]]) : all.ToArray());
            }
            else if (!(op == DecorateString && words[at + 2] == UserSemantic && inputs.Contains(words[at + 1]) && ids.TryGetValue(words[at + 1], out string? own) && semantics.ContainsKey(own))) output.AddRange(all.ToArray());
            at += n;
        }
        return MemoryMarshal.AsBytes<uint>(output.ToArray()).ToArray();
    }

    // ---- The plugins of the CLI ----

    private static readonly Dictionary<string, IShaderTargetBackend> Loaded = [];
    public static string PluginFolder(string name) => Path.Combine(Environment.GetEnvironmentVariable("YOTSUBA_HOME") is { Length: > 0 } h ? h : Probe.DefaultHome(), "plugins", name);
    public static bool HasPlugin(string name) => File.Exists(Path.Combine(PluginFolder(name), "plugin.json"));

    private static byte[] Compile(CompiledCode code, string plugin, uint option)
    {
        lock (Loaded)
        {
            IShaderTargetBackend backend = Backend(plugin);
            try { return backend.Compile(code, option); }
            catch (Exception e) when (e.Message.Contains("build_combined_image_samplers"))
            { throw new NotSupportedException("It needs each texture together with its sampler. In the code, use a sampler2D in place of a Texture2D and a SamplerState.", e); }
        }
    }

    private static IShaderTargetBackend Backend(string name)
    {
        string folder = PluginFolder(name), manifest = Path.Combine(folder, "plugin.json");
        if (!File.Exists(manifest)) throw new FileNotFoundException($"The {name} plugin is not installed. Install it from the Plugins page of the Hub.");
        using JsonDocument about = JsonDocument.Parse(File.ReadAllText(manifest));
        string version = about.RootElement.GetProperty("Version").GetString()!, assembly = Path.GetFileName(about.RootElement.GetProperty("Assembly").GetString()!), key = name + " " + version;
        if (Loaded.TryGetValue(key, out IShaderTargetBackend? have)) return have;
        // It runs from a copy: on Windows a file in use could not be replaced when the plugin is updated.
        string copy = Path.Combine(HubData.Dir, "viewer", "plugins", name, version);
        foreach (string file in Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories))
        {
            string to = Path.Combine(copy, Path.GetRelativePath(folder, file));
            if (File.Exists(to) && new FileInfo(to).Length == new FileInfo(file).Length) continue;
            Directory.CreateDirectory(Path.GetDirectoryName(to)!);
            File.Copy(file, to, overwrite: true);
        }
        Assembly loaded = new PluginContext(copy).LoadFromAssemblyPath(Path.Combine(copy, assembly));
        Type type = loaded.GetTypes().First(t => t is { IsAbstract: false, IsInterface: false } && typeof(IShaderTargetBackend).IsAssignableFrom(t));
        return Loaded[key] = (IShaderTargetBackend)Activator.CreateInstance(type)!;
    }

    /// <summary>The same rules as the CLI: what the Hub already has is shared, and the rest comes from the folder of the plugin.</summary>
    private sealed class PluginContext(string folder) : AssemblyLoadContext(isCollectible: false)
    {
        protected override Assembly? Load(AssemblyName name)
        {
            try { return Default.LoadFromAssemblyName(name.Name!.StartsWith("YotsubaShader", StringComparison.Ordinal) ? new AssemblyName(name.Name) : name); }
            catch (Exception e) when (e is FileNotFoundException or FileLoadException) { }
            string path = Path.Combine(folder, name.Name + ".dll");
            return File.Exists(path) ? LoadFromAssemblyPath(path) : null;
        }

        protected override IntPtr LoadUnmanagedDll(string name)
        {
            string os = OperatingSystem.IsWindows() ? "win" : OperatingSystem.IsMacOS() ? "osx" : "linux", system = os + "-" + RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant();
            string[] folders = [Path.Combine(folder, "native"), Path.Combine(folder, "runtimes", RuntimeInformation.RuntimeIdentifier, "native"), Path.Combine(folder, "runtimes", system, "native"), Path.Combine(folder, "runtimes", os, "native"), folder];
            string[] names = [name, name + ".dll", name + ".dylib", name + ".so", "lib" + name + ".dylib", "lib" + name + ".so"];
            foreach (string path in folders.SelectMany(f => names.Select(n => Path.Combine(f, n))))
                if (File.Exists(path) && NativeLibrary.TryLoad(path, out IntPtr handle)) return handle;
            return IntPtr.Zero;
        }
    }

    // ---- Names ----

    /// <summary>The name of a uniform in the translated code: Config_Glow for the member Glow of Config, or Glow when it is loose.</summary>
    private static string[] NamesOf(EngineUniform u) => [(u.Global + "_" + u.Path).Replace('.', '_').Trim('_'), u.Path.Replace('.', '_')];
    private static bool IsRow(string auto, out int i) { i = auto[^1] - '0'; return (auto.StartsWith("clip") || auto.StartsWith("world")) && i is >= 0 and <= 3; }
    private static int Size(string type) => type is "float" or "int" or "uint" ? 1 : type[^1] - '0';

    // ---- Unity ----

    private static string Unity(CompiledCode code, string name, EngineRequest r)
    {
        Function[] f = code.Reflection.IntermediateLanguage.Functions.ToArray();
        string vertexEntry = f.First(x => x.Stage == Stage.Vertex).HumanName, fragmentEntry = f.First(x => x.Stage == Stage.Fragment).HumanName;
        if (vertexEntry == fragmentEntry) throw new NotSupportedException("The vertex and fragment methods need different names.");
        string[] vertex = Blocks(Interface().Replace(code.ToHlsl(Stage.Vertex), "YS_Vertex_$1")), seen = vertex.Select(b => b.Trim()).ToArray();
        string[] fragment = Blocks(Interface().Replace(code.ToHlsl(Stage.Fragment), "YS_Fragment_$1")).Where(b => !seen.Contains(b.Trim())).ToArray();
        string hlsl = Registers().Replace(string.Join("\n\n", vertex.Concat(fragment)), "");

        var properties = new List<string>(); var defines = new List<string>(); var script = new List<string>();
        bool camera = false;
        foreach (EngineUniform u in r.Uniforms)
        {
            if (NamesOf(u).FirstOrDefault(n => Regex.IsMatch(hlsl, $@"^\s*(?:row_major )?\w+ {Regex.Escape(n)}\b[^;\[]*;", RegexOptions.Multiline)) is not { } n) continue;
            if (u.Auto is { } auto && UnityValue(auto, u.Type, r.RowVectors) is { } value)
            {
                // The engine already has this value, so the uniform goes away and its name stands for it.
                hlsl = Regex.Replace(hlsl, $@"^\s*(?:row_major )?\w+ {Regex.Escape(n)}\b[^;]*;\n", "", RegexOptions.Multiline);
                defines.Add($"#define {n} ({value})");
                camera |= value.Contains("UNITY_MATRIX") && value.Contains('P');
                continue;
            }
            if (u.Type.StartsWith("mat") || u.Value is null) { script.Add(n); continue; }
            double[] v = [.. u.Value, 0, 0, 0, 0];
            properties.Add(u.Type switch
            {
                "float" when u is { Min: { } a, Max: { } b } => $"{n} (\"{u.Path}\", Range({N(a)}, {N(b)})) = {N(v[0])}",
                "float" => $"{n} (\"{u.Path}\", Float) = {N(v[0])}",
                "int" or "uint" => $"{n} (\"{u.Path}\", Integer) = {(int)v[0]}",
                _ when u.Color => $"[HDR] {n} (\"{u.Path}\", Color) = ({List(Size(u.Type) == 3 ? [v[0], v[1], v[2], 1] : v[..4])})",
                _ => $"{n} (\"{u.Path}\", Vector) = ({List(v[..4])})",
            });
        }
        // A buffer whose members all went away.
        hlsl = Regex.Replace(hlsl, @"cbuffer \w+\s*\{\s*\};?\n?", "");
        // Unity reads the filter and the edges of a sampler in its name.
        foreach (Match s in Regex.Matches(hlsl, @"^SamplerState (\w+);", RegexOptions.Multiline).ToArray())
        {
            string own = s.Groups[1].Value;
            EngineTexture? t = r.Textures.FirstOrDefault(x => x.Name == own || "_" + x.Name + "_sampler" == own);
            string state = $"ys{own.Trim('_')}_{(t?.Filter == "nearest" ? "point" : "linear")}_{t?.Wrap switch { "clamp-to-edge" => "clamp", "mirror-repeat" => "mirror", _ => "repeat" }}_sampler";
            hlsl = Regex.Replace(hlsl, $@"\b{own}\b", state);
        }
        foreach (Match t in Regex.Matches(hlsl, @"^Texture(2D|3D|Cube|2DArray|CubeArray)<\w+> (\w+);", RegexOptions.Multiline))
            properties.Add($"{t.Groups[2].Value} (\"{t.Groups[2].Value}\", {(t.Groups[1].Value is "Cube" or "CubeArray" ? t.Groups[1].Value : t.Groups[1].Value)}) = \"white\" {{}}");

        // Without the camera of Unity the shader writes screen coordinates, which some graphics APIs turn over.
        // Without a depth test the depth says nothing, and in the middle it is never cut.
        if (!camera) hlsl = Regex.Replace(hlsl, @"stage_output\.gl_Position = gl_Position;", "gl_Position.y *= _ProjectionParams.x < 0.0 ? -1.0 : 1.0;\n    " + (r.Depth ? "" : "gl_Position.z = 0.5 * gl_Position.w;\n    ") + "stage_output.gl_Position = gl_Position;");
        // The colours are the ones to see on the screen, so a project in linear space gets them converted.
        hlsl = Regex.Replace(hlsl, @"(\s*)stage_output\.(\w+) = (\w+);(\s*return stage_output;\s*\}\s*)$", m => $"{m.Groups[1].Value}stage_output.{m.Groups[2].Value} = {m.Groups[3].Value};\n#ifndef UNITY_COLORSPACE_GAMMA\n    stage_output.{m.Groups[2].Value}.rgb = GammaToLinearSpace(stage_output.{m.Groups[2].Value}.rgb);\n#endif{m.Groups[4].Value}");

        bool mixes = r.Blend != "none";
        var text = new StringBuilder($"// {name}, exported from the Shader Viewer of Yotsuba Shader Hub with the values it had there.\n");
        if (script.Count > 0) text.Append($"// Set from a script, with Material.SetMatrix or Shader.SetGlobalMatrix: {string.Join(", ", script)}\n");
        text.Append($$"""
            Shader "Yotsuba/{{name}}"
            {
                Properties
                {
            {{string.Join("\n", properties.Select(p => "        " + p))}}
                }
                SubShader
                {
                    Tags { "RenderType"="{{(mixes ? "Transparent" : "Opaque")}}" "Queue"="{{(mixes ? "Transparent" : "Geometry")}}" }
                    Pass
                    {
                        Cull {{r.Cull switch { "back" => "Back", "front" => "Front", _ => "Off" }}}
                        ZWrite {{(r.Depth && !mixes ? "On" : "Off")}}
                        ZTest {{(r.Depth ? "LEqual" : "Always")}}
                        Blend {{r.Blend switch { "alpha" => "SrcAlpha OneMinusSrcAlpha", "add" => "SrcAlpha One", "multiply" => "DstColor Zero", _ => "Off" }}}

                        HLSLPROGRAM
                        #pragma vertex {{vertexEntry}}
                        #pragma fragment {{fragmentEntry}}
                        #pragma target 4.5
                        #include "UnityCG.cginc"


            """);
        text.Append(string.Join("\n", defines)).Append("\n\n").Append(hlsl.Trim()).Append("\n            ENDHLSL\n        }\n    }\n}\n");
        return text.ToString();
    }

    [GeneratedRegex(@"\bSPIRV_Cross_(Input|Output)\b")] private static partial Regex Interface();

    /// <summary>Each declaration, struct and function on its own, so what both stages repeat is written once.</summary>
    private static string[] Blocks(string hlsl)
    {
        var all = new List<string>(); var block = new StringBuilder(); int depth = 0;
        foreach (string line in hlsl.ReplaceLineEndings("\n").Split('\n'))
        {
            if (depth == 0 && block.Length == 0 && string.IsNullOrWhiteSpace(line)) continue;
            block.Append(line).Append('\n');
            depth += line.Count(c => c == '{') - line.Count(c => c == '}');
            if (depth == 0 && line.TrimEnd() is { Length: > 0 } end && end[^1] is ';' or '}') { all.Add(block.ToString().TrimEnd()); block.Clear(); }
        }
        if (block.Length > 0) all.Add(block.ToString().TrimEnd());
        return all.ToArray();
    }

    private static string Swizzle(string v, string type) => Size(type) switch { 1 => v + ".x", 2 => v + ".xy", 3 => v + ".xyz", _ => v };

    /// <summary>What Unity has for a value the viewer fills by itself, or null when it has nothing like it.</summary>
    private static string? UnityValue(string auto, string type, bool rows)
    {
        const string clip = "UNITY_MATRIX_MVP", world = "unity_ObjectToWorld";
        if (IsRow(auto, out int i)) return $"{(auto[0] == 'c' ? clip : world)}[{i}]";
        string? matrix = auto switch
        {
            "mvp" => clip, "viewProjection" => "UNITY_MATRIX_VP", "model" => world, "view" => "UNITY_MATRIX_V", "projection" => "UNITY_MATRIX_P", "modelView" => "UNITY_MATRIX_MV",
            "normal" => "transpose(unity_WorldToObject)", "inverseModel" => "unity_WorldToObject", "inverseView" => "UNITY_MATRIX_I_V", _ => null,
        };
        // SPIRV-Cross writes mul(vector, matrix) for matrix × vector, so there the matrix goes the other way.
        if (matrix is not null) return rows ? matrix : $"transpose({matrix})";
        return auto switch
        {
            "time" => "_Time.y", "phase" => "frac(_Time.y / 3.0)", "delta" => "unity_DeltaTime.x", "aspect" => "(_ScreenParams.x / _ScreenParams.y)",
            "resolution" => Swizzle("float4(_ScreenParams.xy, 1.0 / _ScreenParams.xy)", type), "texel" => Swizzle("float4(1.0 / _ScreenParams.xy, _ScreenParams.xy)", type),
            "eye" => Swizzle("float4(_WorldSpaceCameraPos, 1.0)", type), _ => null,
        };
    }

    // ---- Godot ----

    private static Output[] Godot(CompiledCode code, string name, EngineRequest r, IReadOnlyDictionary<string, string> textures)
    {
        bool spatial = r.Option == 0;
        string text = Encoding.UTF8.GetString(Compile(code, "godot", r.Option));
        if (Regex.IsMatch(text, @"^(readonly |writeonly )?buffer ", RegexOptions.Multiline)) throw new NotSupportedException("This shader reads a storage buffer, and the materials of Godot have none.");
        var parameters = new List<string>(); var script = new List<string>();
        foreach (EngineUniform u in r.Uniforms)
        {
            if (NamesOf(u).FirstOrDefault(n => Regex.IsMatch(text, $@"^uniform \w+ {Regex.Escape(n)};", RegexOptions.Multiline)) is not { } n) continue;
            Regex line = new($@"^uniform (\w+) {Regex.Escape(n)};", RegexOptions.Multiline);
            if (u.Auto is { } auto && GodotValue(auto, u.Type, r.RowVectors, spatial) is { } value)
            {
                // Godot only gives these values inside vertex() and fragment(). A function of the shader that reads one gets it from the vertex stage.
                bool shared = !value.Contains("TIME") && Regex.IsMatch(Regex.Replace(text, @"^void (vertex|fragment)\(\)[\s\S]*?^}", "", RegexOptions.Multiline), $@"(?<!uniform \w+ )\b{Regex.Escape(n)}\b");
                text = line.Replace(text, m => shared ? $"varying flat {m.Groups[1].Value} {n};" : $"#define {n} ({value})");
                if (shared) text = Regex.Replace(text, @"^void vertex\(\)\s*\{", m => $"{m.Value}\n    {n} = {value};", RegexOptions.Multiline);
                continue;
            }
            if (u.Type.StartsWith("mat") || u.Value is null) { script.Add(n); continue; }
            string v = u.Type switch
            {
                "float" => N(u.Value[0]), "int" => $"{(int)u.Value[0]}", "uint" => $"{(uint)Math.Max(0, u.Value[0])}u",
                _ => $"{line.Match(text).Groups[1].Value}({(u.Type.StartsWith("float") ? List(u.Value) : string.Join(", ", u.Value.Select(x => (int)x)))})",
            };
            string hint = u is { Type: "float", Min: { } a, Max: { } b } ? $" : hint_range({N(a)}, {N(b)})" : "";
            text = line.Replace(text, $"uniform $1 {n}{hint} = {v};");
        }
        var files = new List<Output>();
        foreach (Match t in Regex.Matches(text, @"^uniform sampler\w+ (\w+);", RegexOptions.Multiline).ToArray())
        {
            string own = t.Groups[1].Value;
            EngineTexture? of = r.Textures.FirstOrDefault(x => x.Name == own);
            text = text.Replace(t.Value, $"{t.Value.TrimEnd(';')} : {(of?.Filter == "nearest" ? "filter_nearest_mipmap" : "filter_linear_mipmap")}, {(of?.Wrap == "clamp-to-edge" ? "repeat_disable" : "repeat_enable")};");
            if (textures.TryGetValue(own, out string? file)) parameters.Add($"{own}|{file}");
        }
        if (spatial)
        {
            string[] modes = r.Blend switch { "add" => ["blend_add"], "multiply" => ["blend_mul"], _ => [] };
            string[] all = ["unshaded", r.Cull switch { "back" => "cull_back", "front" => "cull_front", _ => "cull_disabled" }, .. modes, .. r.Depth ? System.Array.Empty<string>() : ["depth_test_disabled", "depth_draw_never"]];
            text = Regex.Replace(text, @"^render_mode [^;]*;", $"render_mode {string.Join(", ", all)};\n\n// The colours are the ones to see on the screen; Godot works in linear space.\nvec3 ys_linear(vec3 c) {{ c = max(c, vec3(0.0)); return mix(pow((c + vec3(0.055)) / 1.055, vec3(2.4)), c / 12.92, lessThan(c, vec3(0.04045))); }}", RegexOptions.Multiline);
            text = Regex.Replace(text, @"ALBEDO = ([^;]+);", "ALBEDO = ys_linear($1);");
            // Writing the alpha makes a material transparent, so it only stays when the viewer mixes the colours.
            if (r.Blend == "none") text = Regex.Replace(text, @"\s*ALPHA = [^;]+;", "");
        }
        if (script.Count > 0) text = $"// Set from a script, with set_shader_parameter: {string.Join(", ", script)}\n" + text;
        files.Add(Text(name + ".gdshader", text));
        var material = new StringBuilder($"[gd_resource type=\"ShaderMaterial\" load_steps={parameters.Count + 2} format=3]\n\n[ext_resource type=\"Shader\" path=\"{name}.gdshader\" id=\"1\"]\n");
        for (int i = 0; i < parameters.Count; i++) material.Append($"[ext_resource type=\"Texture2D\" path=\"{parameters[i].Split('|')[1]}\" id=\"{i + 2}\"]\n");
        material.Append("\n[resource]\nrender_priority = 0\nshader = ExtResource(\"1\")\n");
        for (int i = 0; i < parameters.Count; i++) material.Append($"shader_parameter/{parameters[i].Split('|')[0]} = ExtResource(\"{i + 2}\")\n");
        files.Add(Text(name + ".tres", material.ToString()));
        return files.ToArray();
    }

    private static string? GodotValue(string auto, string type, bool rows, bool spatial)
    {
        string? common = auto switch { "time" => "TIME", "phase" => "fract(TIME / 3.0)", _ => null };
        if (common is not null || !spatial) return common;
        const string clip = "(PROJECTION_MATRIX * VIEW_MATRIX * MODEL_MATRIX)", world = "MODEL_MATRIX";
        if (IsRow(auto, out int i)) return $"transpose({(auto[0] == 'c' ? clip : world)})[{i}]";
        string? matrix = auto switch
        {
            "mvp" => clip, "viewProjection" => "(PROJECTION_MATRIX * VIEW_MATRIX)", "model" => world, "view" => "VIEW_MATRIX", "projection" => "PROJECTION_MATRIX", "modelView" => "(VIEW_MATRIX * MODEL_MATRIX)",
            "normal" => "transpose(inverse(MODEL_MATRIX))", "inverseModel" => "inverse(MODEL_MATRIX)", "inverseView" => "INV_VIEW_MATRIX", "inverseProjection" => "INV_PROJECTION_MATRIX", _ => null,
        };
        if (matrix is not null) return rows ? $"transpose({matrix})" : matrix;
        return auto switch
        {
            "aspect" => "(VIEWPORT_SIZE.x / VIEWPORT_SIZE.y)", "resolution" => Swizzle("vec4(VIEWPORT_SIZE, 1.0 / VIEWPORT_SIZE)", type), "texel" => Swizzle("vec4(1.0 / VIEWPORT_SIZE, VIEWPORT_SIZE)", type),
            "eye" => Swizzle("vec4(CAMERA_POSITION_WORLD, 1.0)", type), _ => null,
        };
    }

    // ---- MonoGame, KNI and FNA ----

    /// <summary>A class that gives the effect its values: those of the viewer, and the time and the camera of the game.</summary>
    private static string Xna(string name, EngineRequest r)
    {
        var lines = new List<string>(); bool mouse = false;
        foreach (EngineUniform u in r.Uniforms)
        {
            string parameter = NamesOf(u)[0], loose = NamesOf(u)[1], value;
            int size = Size(u.Type);
            if (u.Auto is { } auto)
            {
                string? v = XnaValue(auto, u.Type, r.RowVectors);
                if (v is null) { lines.Add($"// {parameter}: set it from your game."); continue; }
                value = v; mouse |= v.Contains("Mouse");
            }
            else if (u.Value is null) continue;
            else if (u.Type.StartsWith("mat")) { if (u.Value.Length != 16) continue; value = $"new Matrix({string.Join(", ", u.Value.Select(x => N(x) + "f"))})"; if (!r.RowVectors) value = $"Matrix.Transpose({value})"; }
            else if (u.Type is "int" or "uint") value = $"{(int)u.Value[0]}";
            else if (!u.Type.StartsWith("float")) continue;
            else { string v = string.Join(", ", u.Value.Select(x => N(x) + "f")); value = size == 1 ? v : $"new Vector{size}({v})"; }
            lines.Add($"(p[\"{parameter}\"]{(loose != parameter && loose.Length > 0 ? $" ?? p[\"{loose}\"]" : "")})?.SetValue({value});");
        }
        foreach (EngineTexture t in r.Textures.Where(x => !x.Sampler)) lines.Add($"// p[\"{t.Name}\"]?.SetValue(yourTexture);");
        return $$"""
            // Values of {{name}}, exported from the Shader Viewer of Yotsuba Shader Hub.
            using System;
            using Microsoft.Xna.Framework;
            using Microsoft.Xna.Framework.Graphics;{{(mouse ? "\nusing Microsoft.Xna.Framework.Input;" : "")}}

            public static class {{name}}Values
            {
                /// <summary>Call it before drawing: effect.CurrentTechnique.Passes[0].Apply() comes after.</summary>
                public static void Apply(Effect effect, GameTime time, Matrix world, Matrix view, Matrix projection)
                {
                    EffectParameterCollection p = effect.Parameters;
                    Viewport screen = effect.GraphicsDevice.Viewport;
            {{string.Join("\n", lines.Select(l => "        " + l))}}
                }
            }

            """;
    }

    private static string? XnaValue(string auto, string type, bool rows)
    {
        const string clip = "(world * view * projection)";
        if (IsRow(auto, out int i)) { string m = auto[0] == 'c' ? clip : "world"; return $"new Vector4({string.Join(", ", new[] { 1, 2, 3, 4 }.Select(k => $"{m}.M{k}{i + 1}"))})"; }
        string? matrix = auto switch
        {
            "mvp" => clip, "viewProjection" => "view * projection", "model" => "world", "view" => "view", "projection" => "projection", "modelView" => "world * view", "normal" => "Matrix.Transpose(Matrix.Invert(world))",
            "inverseModel" => "Matrix.Invert(world)", "inverseView" => "Matrix.Invert(view)", "inverseProjection" => "Matrix.Invert(projection)", "inverseViewProjection" => "Matrix.Invert(view * projection)", _ => null,
        };
        // SetValue already turns the matrix, as the shaders of XNA expect. One that multiplies the vector on the left reads it the other way in this compiler.
        if (matrix is not null) return rows ? $"Matrix.Transpose({matrix})" : matrix;
        int size = Size(type);
        string Vector(params string[] v) => size == 1 ? v[0] : $"new Vector{size}({string.Join(", ", v.Take(size))})";
        string eye = "Matrix.Invert(view).Translation";
        return auto switch
        {
            "time" => "(float)time.TotalGameTime.TotalSeconds", "phase" => "(float)(time.TotalGameTime.TotalSeconds / 3 % 1)", "delta" => "(float)time.ElapsedGameTime.TotalSeconds", "aspect" => "screen.AspectRatio",
            "resolution" => Vector("screen.Width", "screen.Height", "1f / screen.Width", "1f / screen.Height"), "texel" => Vector("1f / screen.Width", "1f / screen.Height", "screen.Width", "screen.Height"),
            "eye" => size == 3 ? eye : $"new Vector4({eye}, 1f)", "mouse" => Vector("Mouse.GetState().X", "Mouse.GetState().Y", "0f", "0f"), _ => null,
        };
    }
}
