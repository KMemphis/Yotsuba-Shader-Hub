using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using YotsubaShader.Extensions;

namespace YotsubaShader.Hub.Viewer;

/// <summary>SPIR-V to WGSL through the native naga library the yotsuba CLI ships.</summary>
internal static unsafe partial class Naga
{
    private const string Library = "yotsuba_naga";

    [LibraryImport(Library)]
    private static partial int ys_naga_spirv_to_wgsl(byte* spirv, nuint length, byte** output, nuint* outputLength);

    [LibraryImport(Library)]
    private static partial void ys_naga_free(byte* pointer, nuint length);

    static Naga() => NativeLibrary.SetDllImportResolver(typeof(Naga).Assembly, Resolve);

    public static string ToWgsl(byte[] spirv)
    {
        spirv = SpirvSamplers.SplitCombined(SpirvVersion.LowerCopyLogical(spirv));
        byte* output = null;
        nuint length = 0;
        int status;
        fixed (byte* input = spirv) status = ys_naga_spirv_to_wgsl(input, (nuint)spirv.Length, &output, &length);
        try
        {
            string text = Encoding.UTF8.GetString(output, checked((int)length));
            return status == 0 ? text : throw new InvalidOperationException("The preview could not convert this shader to WGSL: " + text);
        }
        finally { ys_naga_free(output, length); }
    }

    private static nint Resolve(string name, Assembly assembly, DllImportSearchPath? path)
    {
        if (name != Library) return 0;
        string file = OperatingSystem.IsWindows() ? "yotsuba_naga.dll" : OperatingSystem.IsMacOS() ? "libyotsuba_naga.dylib" : "libyotsuba_naga.so";
        string os = OperatingSystem.IsWindows() ? "win" : OperatingSystem.IsMacOS() ? "osx" : "linux";
        string arch = RuntimeInformation.ProcessArchitecture == Architecture.Arm64 ? "arm64" : "x64";
        string full = Path.Combine(AppContext.BaseDirectory, "runtimes", $"{os}-{arch}", "native", file);
        return File.Exists(full) && NativeLibrary.TryLoad(full, out nint handle) ? handle : 0;
    }
}
