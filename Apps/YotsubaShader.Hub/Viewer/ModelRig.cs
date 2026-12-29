using System.Numerics;
using System.Runtime.InteropServices;
using System.Text.Json;
using SharpGLTF.Schema2;

namespace YotsubaShader.Hub.Viewer;

/// <summary>
/// What a model with animations needs to move: the vertices before any bone moves them, which matrices move each one,
/// the nodes and the morph targets. The page works out the pose of every frame from this and one <see cref="Clip"/>.
/// </summary>
internal sealed class ModelRig
{
    /// <summary>With more vertices than this the moved ones do not fit in the storage buffer that every graphics card has.</summary>
    public const int MaxVertices = 2_000_000;

    private sealed record Morph(int Node, int Target, int Start, int Count);

    private readonly ModelRoot _model;
    /// <summary>Four or eight for the whole model.</summary>
    private readonly int _influences;
    /// <summary>Position, normal and tangent of each vertex: 3 + 3 + 4 numbers.</summary>
    private readonly List<float> _bind = [], _weights = [], _deltas = [];
    private readonly List<uint> _joints = [], _moved = [];
    private readonly List<(int Node, Matrix4x4 Inverse)> _palette = [];
    private readonly Dictionary<object, int> _bases = [];
    private readonly List<Morph> _morphs = [];

    public ModelRig(ModelRoot model)
    {
        _model = model;
        _influences = model.LogicalMeshes.SelectMany(m => m.Primitives).Any(p => p.GetVertexAccessor("JOINTS_1") is not null) ? 8 : 4;
    }

    public static bool Fits(ModelRoot model) =>
        model.LogicalAnimations.Any(a => a.Channels.Any(c => c.TargetNode is not null))
        && model.LogicalMeshes.Sum(m => m.Primitives.Sum(p => (long)(p.GetVertexAccessor("POSITION")?.Count ?? 0)) * Math.Max(1, m.VisualParents.Count())) <= MaxVertices;

    public void Add(Node node, MeshPrimitive primitive, int count)
    {
        int from = _bind.Count / 10;
        float[] p = Values(primitive, "POSITION", 3, count), n = Values(primitive, "NORMAL", 3, count), t = Values(primitive, "TANGENT", 4, count);
        for (int i = 0; i < count; i++) { _bind.AddRange(p.AsSpan(i * 3, 3)); _bind.AddRange(n.AsSpan(i * 3, 3)); _bind.AddRange(t.AsSpan(i * 4, 4)); }
        if (!Skinned(node, primitive, count))
        {
            uint own = (uint)Base(node, () => [(node.LogicalIndex, Matrix4x4.Identity)]);
            for (int i = 0; i < count; i++) for (int k = 0; k < _influences; k++) { _joints.Add(own); _weights.Add(k == 0 ? 1 : 0); }
        }
        for (int target = 0; target < primitive.MorphTargetsCount; target++) AddMorph(node, primitive, target, from, count);
    }

    private int Base(object owner, Func<IEnumerable<(int, Matrix4x4)>> matrices)
    {
        if (!_bases.TryGetValue(owner, out int start)) { _bases[owner] = start = _palette.Count; _palette.AddRange(matrices()); }
        return start;
    }

    private bool Skinned(Node node, MeshPrimitive primitive, int count)
    {
        if (node.Skin is not { } skin || primitive.GetVertexAccessor("JOINTS_0") is null || primitive.GetVertexAccessor("WEIGHTS_0") is null) return false;
        var inverse = skin.InverseBindMatrices;
        int start = Base(skin, () => skin.Joints.Select((j, i) => (j.LogicalIndex, i < inverse.Count ? inverse[i] : Matrix4x4.Identity))), bones = skin.Joints.Count;
        var joints = new float[_influences / 4][];
        var weights = new float[_influences / 4][];
        for (int set = 0; set < joints.Length; set++) { joints[set] = Values(primitive, $"JOINTS_{set}", 4, count); weights[set] = Values(primitive, $"WEIGHTS_{set}", 4, count); }
        for (int i = 0; i < count; i++)
        {
            float sum = 0;
            for (int k = 0; k < _influences; k++) sum += weights[k / 4][i * 4 + k % 4];
            for (int k = 0; k < _influences; k++)
            {
                _joints.Add((uint)(start + Math.Clamp((int)joints[k / 4][i * 4 + k % 4], 0, bones - 1)));
                _weights.Add(sum > 0 ? weights[k / 4][i * 4 + k % 4] / sum : k == 0 ? 1 : 0);
            }
        }
        return true;
    }

    /// <summary>Only the vertices that the target moves are kept: a gesture of the face does not touch the rest of the body.</summary>
    private void AddMorph(Node node, MeshPrimitive primitive, int target, int from, int count)
    {
        var accessors = primitive.GetMorphTargetAccessors(target);
        float[] p = Read(accessors.GetValueOrDefault("POSITION"), 3, count), n = Read(accessors.GetValueOrDefault("NORMAL"), 3, count);
        int start = _moved.Count;
        for (int i = 0; i < count; i++)
        {
            ReadOnlySpan<float> a = p.AsSpan(i * 3, 3), b = n.AsSpan(i * 3, 3);
            if (!a.ContainsAnyExcept(0f) && !b.ContainsAnyExcept(0f)) continue;
            _moved.Add((uint)(from + i)); _deltas.AddRange(a); _deltas.AddRange(b);
        }
        if (_moved.Count > start) _morphs.Add(new(node.LogicalIndex, target, start, _moved.Count - start));
    }

    private static float[] Values(MeshPrimitive primitive, string name, int size, int count) => Read(primitive.GetVertexAccessor(name), size, count);

    /// <summary>Zeros for what the model does not have or cannot be read.</summary>
    private static float[] Read(Accessor? accessor, int size, int count)
    {
        var values = new float[size * count];
        try
        {
            if (accessor is null || accessor.Count < count) return values;
            if (size == 3) { var l = accessor.AsVector3Array(); for (int i = 0; i < count; i++) l[i].CopyTo(values, i * 3); }
            else { var l = accessor.AsVector4Array(); for (int i = 0; i < count; i++) l[i].CopyTo(values, i * 4); }
        }
        catch (Exception e) when (e is IndexOutOfRangeException or ArgumentException or InvalidOperationException) { return new float[size * count]; }
        return values;
    }

    /// <summary>Works out the normals of a model that has none. A mirrored part has its triangles the other way round.</summary>
    public void FillNormals(List<uint> indices, IEnumerable<(int Start, int Count, bool Mirrored)> parts)
    {
        int count = _bind.Count / 10;
        var smooth = new Vector3[count];
        Vector3 P(int i) => new(_bind[i * 10], _bind[i * 10 + 1], _bind[i * 10 + 2]);
        foreach (var part in parts)
            for (int i = part.Start; i + 2 < part.Start + part.Count; i += 3)
            {
                int a = (int)indices[i], b = (int)indices[i + 1], c = (int)indices[i + 2];
                Vector3 face = Vector3.Cross(P(b) - P(a), P(c) - P(a)) * (part.Mirrored ? -1 : 1);
                smooth[a] += face; smooth[b] += face; smooth[c] += face;
            }
        for (int i = 0; i < count; i++)
        {
            if (_bind[i * 10 + 3] != 0 || _bind[i * 10 + 4] != 0 || _bind[i * 10 + 5] != 0) continue;
            Vector3 v = smooth[i].LengthSquared() > 1e-20f ? Vector3.Normalize(smooth[i]) : Vector3.UnitY;
            _bind[i * 10 + 3] = v.X; _bind[i * 10 + 4] = v.Y; _bind[i * 10 + 5] = v.Z;
        }
    }

    /// <summary>The part of the header that describes it. The offsets are in bytes, in the order <see cref="Write"/> uses.</summary>
    public object Header(int offset, Matrix4x4 fit)
    {
        int joints = offset + _bind.Count * 4, weights = joints + _joints.Count * 4, moved = weights + _weights.Count * 4;
        return new
        {
            influences = _influences, fit = Numbers(fit), bind = offset, joints, weights, moved, deltas = moved + _moved.Count * 4,
            nodes = _model.LogicalNodes.Select(n =>
            {
                n.LocalTransform.TryDecompose(out Vector3 s, out Quaternion r, out Vector3 t);
                IReadOnlyList<float> morph = n.GetMorphWeights() is { Count: > 0 } own ? own : n.Mesh?.GetMorphWeights() ?? [];
                return new { parent = n.VisualParent?.LogicalIndex ?? -1, matrix = Numbers(n.LocalMatrix), t = new[] { t.X, t.Y, t.Z }, r = new[] { r.X, r.Y, r.Z, r.W }, s = new[] { s.X, s.Y, s.Z }, weights = morph };
            }),
            palette = _palette.Select(p => new { node = p.Node, inverse = Numbers(p.Inverse) }),
            morphs = _morphs.Select(m => new { node = m.Node, target = m.Target, start = m.Start, count = m.Count }),
            clips = _model.LogicalAnimations.Select(a => new { name = string.IsNullOrWhiteSpace(a.Name) ? $"Animation {a.LogicalIndex + 1}" : a.Name, duration = a.Duration }),
        };
    }

    public void Write(BinaryWriter w)
    {
        w.Write(MemoryMarshal.AsBytes(CollectionsMarshal.AsSpan(_bind)));
        w.Write(MemoryMarshal.AsBytes(CollectionsMarshal.AsSpan(_joints)));
        w.Write(MemoryMarshal.AsBytes(CollectionsMarshal.AsSpan(_weights)));
        w.Write(MemoryMarshal.AsBytes(CollectionsMarshal.AsSpan(_moved)));
        w.Write(MemoryMarshal.AsBytes(CollectionsMarshal.AsSpan(_deltas)));
    }

    /// <summary>The numbers in memory order, which are the columns of the matrix for the page. JSON has no NaN.</summary>
    private static float[] Numbers(Matrix4x4 m) => [.. MemoryMarshal.Cast<Matrix4x4, float>(new ReadOnlySpan<Matrix4x4>(in m)).ToArray().Select(v => float.IsFinite(v) ? v : 0)];

    /// <summary>The keys of one animation: a header like the one of the model and, for each channel, its times and its values.</summary>
    public static void WriteClip(ModelRoot model, int index, Stream output)
    {
        var data = new List<float>();
        var channels = new List<object>();
        foreach (AnimationChannel c in model.LogicalAnimations[index].Channels)
        {
            if (c.TargetNode is not { } node) continue;
            (string Path, string Mode, int Keys, int At)? made = c.TargetNodePath switch
            {
                PropertyPath.translation => Keys("t", c.GetTranslationSampler(), v => [v.X, v.Y, v.Z], data),
                PropertyPath.scale => Keys("s", c.GetScaleSampler(), v => [v.X, v.Y, v.Z], data),
                PropertyPath.rotation => Keys("r", c.GetRotationSampler(), v => [v.X, v.Y, v.Z, v.W], data),
                PropertyPath.weights => Keys("w", c.GetMorphSampler(), v => v, data),
                _ => null,
            };
            if (made is { Keys: > 0 } m) channels.Add(new { node = node.LogicalIndex, path = m.Path, mode = m.Mode, keys = m.Keys, at = m.At, end = data.Count });
        }
        using var w = new BinaryWriter(output, System.Text.Encoding.UTF8, leaveOpen: true);
        WriteHeader(w, new { duration = model.LogicalAnimations[index].Duration, channels });
        w.Write(MemoryMarshal.AsBytes(CollectionsMarshal.AsSpan(data)));
    }

    private static (string, string, int, int) Keys<T>(string path, IAnimationSampler<T> sampler, Func<T, float[]> numbers, List<float> data)
    {
        int at = data.Count;
        if (sampler.InterpolationMode == AnimationInterpolationMode.CUBICSPLINE)
        {
            var keys = sampler.GetCubicKeys().ToArray();
            data.AddRange(keys.Select(k => k.Item1));
            foreach (var k in keys) { data.AddRange(numbers(k.Item2.Item1)); data.AddRange(numbers(k.Item2.Item2)); data.AddRange(numbers(k.Item2.Item3)); }
            return (path, "cubic", keys.Length, at);
        }
        var plain = sampler.GetLinearKeys().ToArray();
        data.AddRange(plain.Select(k => k.Item1));
        foreach (var k in plain) data.AddRange(numbers(k.Item2));
        return (path, sampler.InterpolationMode == AnimationInterpolationMode.STEP ? "step" : "linear", plain.Length, at);
    }

    /// <summary>u32 length and the JSON, padded with spaces to 4 bytes so the numbers after it are aligned.</summary>
    public static void WriteHeader(BinaryWriter w, object header)
    {
        byte[] json = JsonSerializer.SerializeToUtf8Bytes(header);
        int length = (json.Length + 3) / 4 * 4;
        w.Write((uint)length); w.Write(json);
        for (int i = json.Length; i < length; i++) w.Write((byte)' ');
    }
}
