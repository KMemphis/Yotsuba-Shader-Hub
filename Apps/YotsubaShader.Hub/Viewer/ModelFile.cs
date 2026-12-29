using System.Globalization;
using System.Numerics;
using SharpGLTF.Memory;
using SharpGLTF.Schema2;

namespace YotsubaShader.Hub.Viewer;

/// <summary>
/// The triangles of a .glb, .gltf or .obj, with every vertex attribute the file has. Positions are centred and scaled
/// to fit a box of 2 units.
/// </summary>
internal sealed class ModelFile
{
    private sealed class Channel(int size) { public readonly int Size = size; public readonly List<float> Data = []; }
    private sealed record Part(int Start, int Count, int Material, bool Mirrored = false);
    private sealed record MaterialInfo(string Name, Dictionary<string, int> Images, float[] BaseColor);

    // Many exporters write details that the specification does not allow, often in animations, and most still work.
    private static readonly ReadSettings Tolerant = new() { Validation = SharpGLTF.Validation.ValidationMode.Skip };

    private readonly SortedDictionary<string, Channel> _channels = new(StringComparer.Ordinal);
    private readonly List<uint> _indices = [];
    private readonly List<Part> _parts = [];
    private readonly List<MaterialInfo> _materials = [];
    private int _count;
    /// <summary>Only for a model with animations.</summary>
    private ModelRig? _rig;
    private Matrix4x4 _fit = Matrix4x4.Identity;

    public static ModelFile Load(string path) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".glb" or ".gltf" => FromGltf(path),
        ".obj" => FromObj(path),
        var e => throw new NotSupportedException($"{e} models are not supported. Use .glb, .gltf or .obj."),
    };

    /// <summary>One of the images inside a .glb or .gltf.</summary>
    public static (byte[] Bytes, string Mime) Image(string path, int index)
    {
        MemoryImage image = ModelRoot.Load(path, Tolerant).LogicalImages[index].Content;
        return (image.Content.ToArray(), image.MimeType);
    }

    /// <summary>The keys of one of the animations of a .glb or .gltf.</summary>
    public static void WriteClip(string path, int index, Stream output) => ModelRig.WriteClip(ModelRoot.Load(path, Tolerant), index, output);

    private Channel Get(string name, int size)
    {
        if (!_channels.TryGetValue(name, out Channel? c)) _channels[name] = c = new Channel(size);
        return c;
    }

    private static ModelFile FromGltf(string path)
    {
        ModelRoot model = ModelRoot.Load(path, Tolerant);
        var m = new ModelFile();
        foreach (Material material in model.LogicalMaterials)
        {
            var images = new Dictionary<string, int>();
            float[] color = [1, 1, 1, 1];
            foreach (MaterialChannel c in material.Channels)
            {
                if (c.Texture?.PrimaryImage is { } image) images[c.Key] = image.LogicalIndex;
                if (c.Key == "BaseColor") color = [c.Color.X, c.Color.Y, c.Color.Z, c.Color.W];
            }
            m._materials.Add(new(material.Name ?? $"Material {material.LogicalIndex + 1}", images, color));
        }
        if (ModelRig.Fits(model)) m._rig = new(model);
        foreach (Node node in (model.DefaultScene ?? model.LogicalScenes[0]).VisualChildren) m.Visit(node, Matrix4x4.Identity);
        return m.Finish();
    }

    private void Visit(Node node, Matrix4x4 parent)
    {
        Matrix4x4 world = node.LocalMatrix * parent;
        foreach (MeshPrimitive primitive in node.Mesh?.Primitives ?? [])
        {
            if (primitive.DrawPrimitiveType is not (PrimitiveType.TRIANGLES or PrimitiveType.TRIANGLE_STRIP or PrimitiveType.TRIANGLE_FAN)) continue;
            if (primitive.GetVertexAccessor("POSITION") is not { } position) continue;
            int from = _count, count = position.Count, start = _indices.Count;
            Matrix4x4[]? pose = Pose(node, primitive, count);
            Matrix4x4.Invert(world, out Matrix4x4 inverse);
            Matrix4x4 normals = Matrix4x4.Transpose(inverse);
            foreach ((string name, Accessor accessor) in primitive.VertexAccessors)
            {
                int size = accessor.Dimensions switch { DimensionType.SCALAR => 1, DimensionType.VEC2 => 2, DimensionType.VEC3 => 3, DimensionType.VEC4 => 4, _ => 0 };
                if (size == 0) continue;
                if (name.StartsWith("COLOR_")) size = 4;
                Channel c = Get(name, size);
                Pad(name, c, from);
                float[] values;
                try { values = Read(name, accessor, size, count); }
                // One damaged attribute does not stop the rest of the model from being seen.
                catch (Exception) when (name != "POSITION") { values = new float[size * count]; }
                if (name == "POSITION") for (int i = 0; i < count; i++) Put(values, i * 3, Vector3.Transform(At(values, i * 3), pose?[i] ?? world));
                if (name == "NORMAL") for (int i = 0; i < count; i++) Put(values, i * 3, Safe(Vector3.TransformNormal(At(values, i * 3), pose?[i] ?? normals)));
                if (name == "TANGENT") for (int i = 0; i < count; i++) Put(values, i * 4, Safe(Vector3.TransformNormal(At(values, i * 4), pose?[i] ?? world)));
                for (int k = 0; k < count; k++) for (int j = 0; j < c.Size; j++) c.Data.Add(j < size ? values[k * size + j] : 0);
            }
            _rig?.Add(node, primitive, count);
            _count += count;
            bool mirrored = (pose is { Length: > 0 } ? pose[0] : world).GetDeterminant() < 0;
            foreach ((int a, int b, int c) in primitive.GetTriangleIndices())
            {
                _indices.Add((uint)(from + a));
                _indices.Add((uint)(from + (mirrored ? c : b)));
                _indices.Add((uint)(from + (mirrored ? b : c)));
            }
            _parts.Add(new(start, _indices.Count - start, primitive.Material?.LogicalIndex ?? -1, mirrored));
        }
        foreach (Node child in node.VisualChildren) Visit(child, world);
    }

    /// <summary>For a model with bones, the matrix that puts each vertex where the skeleton at rest has it. The node of the mesh does not count.</summary>
    private static Matrix4x4[]? Pose(Node node, MeshPrimitive primitive, int count)
    {
        if (node.Skin is not { } skin || primitive.GetVertexAccessor("JOINTS_0") is not { } joints || primitive.GetVertexAccessor("WEIGHTS_0") is not { } weights) return null;
        try
        {
            var inverse = skin.InverseBindMatrices;
            Matrix4x4[] bones = skin.Joints.Select((j, i) => (i < inverse.Count ? inverse[i] : Matrix4x4.Identity) * j.WorldMatrix).ToArray();
            var js = joints.AsVector4Array();
            var ws = weights.AsVector4Array();
            var pose = new Matrix4x4[count];
            for (int i = 0; i < count; i++)
            {
                Vector4 w = ws[i], j = js[i];
                float sum = w.X + w.Y + w.Z + w.W;
                if (sum <= 0) { pose[i] = bones[(int)j.X]; continue; }
                pose[i] = (bones[(int)j.X] * w.X + bones[(int)j.Y] * w.Y + bones[(int)j.Z] * w.Z + bones[(int)j.W] * w.W) * (1 / sum);
            }
            return pose;
        }
        catch (Exception e) when (e is IndexOutOfRangeException or ArgumentException or InvalidOperationException) { return null; }
    }

    private static float[] Read(string name, Accessor a, int size, int count)
    {
        var values = new float[size * count];
        if (name.StartsWith("COLOR_")) { var l = a.AsColorArray(1); for (int i = 0; i < count; i++) { values[i * 4] = l[i].X; values[i * 4 + 1] = l[i].Y; values[i * 4 + 2] = l[i].Z; values[i * 4 + 3] = l[i].W; } return values; }
        switch (size)
        {
            case 1: { var l = a.AsScalarArray(); for (int i = 0; i < count; i++) values[i] = l[i]; break; }
            case 2: { var l = a.AsVector2Array(); for (int i = 0; i < count; i++) { values[i * 2] = l[i].X; values[i * 2 + 1] = l[i].Y; } break; }
            case 3: { var l = a.AsVector3Array(); for (int i = 0; i < count; i++) Put(values, i * 3, l[i]); break; }
            case 4: { var l = a.AsVector4Array(); for (int i = 0; i < count; i++) { values[i * 4] = l[i].X; values[i * 4 + 1] = l[i].Y; values[i * 4 + 2] = l[i].Z; values[i * 4 + 3] = l[i].W; } break; }
        }
        return values;
    }

    private static Vector3 At(float[] v, int i) => new(v[i], v[i + 1], v[i + 2]);
    private static void Put(float[] v, int i, Vector3 p) { v[i] = p.X; v[i + 1] = p.Y; v[i + 2] = p.Z; }
    private static Vector3 Safe(Vector3 v) => v.LengthSquared() > 1e-20f ? Vector3.Normalize(v) : Vector3.UnitY;

    /// <summary>Fills an attribute that some parts of the model do not have: white for colours, zero for the rest.</summary>
    private static void Pad(string name, Channel c, int vertices)
    {
        while (c.Data.Count < vertices * c.Size) c.Data.Add(name.StartsWith("COLOR_") ? 1 : 0);
    }

    private static ModelFile FromObj(string path)
    {
        List<Vector3> points = [], normals = [];
        List<Vector2> uvs = [];
        var m = new ModelFile();
        Channel p = m.Get("POSITION", 3), n = m.Get("NORMAL", 3), t = m.Get("TEXCOORD_0", 2);
        var vertices = new Dictionary<(int, int, int), uint>();
        var materials = new Dictionary<string, int>();
        int start = 0, material = -1;
        float F(string s) => float.Parse(s, CultureInfo.InvariantCulture);
        int Index(string[] c, int at, int count) => c.Length > at && c[at].Length > 0 ? int.Parse(c[at], CultureInfo.InvariantCulture) is var v && v < 0 ? count + v : v - 1 : -1;
        void Close() { if (m._indices.Count > start) m._parts.Add(new(start, m._indices.Count - start, material)); start = m._indices.Count; }
        foreach (string line in File.ReadLines(path))
        {
            string[] w = line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            if (w.Length < 2) continue;
            switch (w[0])
            {
                case "v": points.Add(new(F(w[1]), F(w[2]), F(w[3]))); break;
                case "vn": normals.Add(new(F(w[1]), F(w[2]), F(w[3]))); break;
                case "vt": uvs.Add(new(F(w[1]), w.Length > 2 ? 1 - F(w[2]) : 0)); break;
                case "usemtl":
                    Close();
                    string name = string.Join(' ', w.Skip(1));
                    if (!materials.TryGetValue(name, out material)) { materials[name] = material = m._materials.Count; m._materials.Add(new(name, [], [1, 1, 1, 1])); }
                    break;
                case "f":
                    uint[] corners = w.Skip(1).Select(part =>
                    {
                        string[] c = part.Split('/');
                        var key = (Index(c, 0, points.Count), Index(c, 1, uvs.Count), Index(c, 2, normals.Count));
                        if (vertices.TryGetValue(key, out uint id)) return id;
                        vertices[key] = id = (uint)m._count++;
                        Vector3 a = points[key.Item1], b = key.Item3 >= 0 ? normals[key.Item3] : Vector3.Zero;
                        Vector2 uv = key.Item2 >= 0 ? uvs[key.Item2] : Vector2.Zero;
                        p.Data.AddRange([a.X, a.Y, a.Z]); n.Data.AddRange([b.X, b.Y, b.Z]); t.Data.AddRange([uv.X, uv.Y]);
                        return id;
                    }).ToArray();
                    for (int i = 1; i + 1 < corners.Length; i++) m._indices.AddRange([corners[0], corners[i], corners[i + 1]]);
                    break;
            }
        }
        Close();
        if (uvs.Count == 0) m._channels.Remove("TEXCOORD_0");
        return m.Finish();
    }

    private ModelFile Finish()
    {
        if (_count == 0 || _indices.Count == 0) throw new InvalidDataException("The model has no triangles.");
        foreach ((string name, Channel c) in _channels) Pad(name, c, _count);
        List<float> p = _channels["POSITION"].Data;
        Vector3 min = new(float.MaxValue), max = new(float.MinValue);
        Vector3 P(int i) => new(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
        for (int i = 0; i < _count; i++) { min = Vector3.Min(min, P(i)); max = Vector3.Max(max, P(i)); }
        Vector3 centre = (min + max) / 2, extent = max - min;
        float scale = 2 / Math.Max(1e-6f, Math.Max(extent.X, Math.Max(extent.Y, extent.Z)));
        for (int i = 0; i < _count; i++) { Vector3 v = (P(i) - centre) * scale; p[i * 3] = v.X; p[i * 3 + 1] = v.Y; p[i * 3 + 2] = v.Z; }

        _fit = Matrix4x4.CreateTranslation(-centre) * Matrix4x4.CreateScale(scale);
        _rig?.FillNormals(_indices, _parts.Select(p => (p.Start, p.Count, p.Mirrored)));

        Channel normal = Get("NORMAL", 3);
        Pad("NORMAL", normal, _count);
        var smooth = new Vector3[_count];
        for (int i = 0; i + 2 < _indices.Count; i += 3)
        {
            int a = (int)_indices[i], b = (int)_indices[i + 1], c = (int)_indices[i + 2];
            Vector3 face = Vector3.Cross(P(b) - P(a), P(c) - P(a));
            smooth[a] += face; smooth[b] += face; smooth[c] += face;
        }
        for (int i = 0; i < _count; i++)
        {
            if (normal.Data[i * 3] != 0 || normal.Data[i * 3 + 1] != 0 || normal.Data[i * 3 + 2] != 0) continue;
            Vector3 v = Safe(smooth[i]);
            normal.Data[i * 3] = v.X; normal.Data[i * 3 + 1] = v.Y; normal.Data[i * 3 + 2] = v.Z;
        }
        return this;
    }

    /// <summary>u32 header length, header as JSON padded to 4 bytes, the attributes as float32, the indices as uint32 and what the animations need.</summary>
    public void Write(Stream output)
    {
        int offset = 0;
        var attributes = _channels.Select(c => { var a = new { name = c.Key, size = c.Value.Size, offset }; offset += c.Value.Data.Count * 4; return a; }).ToArray();
        using var w = new BinaryWriter(output, System.Text.Encoding.UTF8, leaveOpen: true);
        ModelRig.WriteHeader(w, new
        {
            vertices = _count, indices = _indices.Count, attributes, indexOffset = offset,
            parts = _parts.Select(p => new { start = p.Start, count = p.Count, material = p.Material }),
            materials = _materials.Select(m => new { name = m.Name, images = m.Images, baseColor = m.BaseColor }),
            rig = _rig?.Header(offset + _indices.Count * 4, _fit),
        });
        foreach (Channel c in _channels.Values) w.Write(System.Runtime.InteropServices.MemoryMarshal.AsBytes(System.Runtime.InteropServices.CollectionsMarshal.AsSpan(c.Data)));
        w.Write(System.Runtime.InteropServices.MemoryMarshal.AsBytes(System.Runtime.InteropServices.CollectionsMarshal.AsSpan(_indices)));
        _rig?.Write(w);
    }
}
