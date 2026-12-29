using System.Runtime.InteropServices;

namespace YotsubaShader.Hub;

/// <summary>
/// The full screen of macOS. Photino only makes the window as large as the screen, under the menu bar, and does not give it
/// its size back.
/// </summary>
internal static class MacWindow
{
    private const long FullScreenStyle = 1 << 14;

    [DllImport("/usr/lib/libobjc.dylib")] private static extern IntPtr objc_getClass(string name);
    [DllImport("/usr/lib/libobjc.dylib")] private static extern IntPtr sel_registerName(string name);
    [DllImport("/usr/lib/libobjc.dylib", EntryPoint = "objc_msgSend")] private static extern IntPtr Send(IntPtr target, IntPtr selector);
    [DllImport("/usr/lib/libobjc.dylib", EntryPoint = "objc_msgSend")] private static extern IntPtr Send(IntPtr target, IntPtr selector, IntPtr argument);

    /// <summary>On the main thread.</summary>
    public static void FullScreen(bool on)
    {
        IntPtr app = Send(objc_getClass("NSApplication"), sel_registerName("sharedApplication"));
        IntPtr window = Send(app, sel_registerName("mainWindow"));
        // While another program is in front there is no main window, and the Hub only has this one.
        if (window == IntPtr.Zero) window = Send(Send(app, sel_registerName("windows")), sel_registerName("firstObject"));
        if (window == IntPtr.Zero) return;
        bool now = (Send(window, sel_registerName("styleMask")).ToInt64() & FullScreenStyle) != 0;
        if (now != on) Send(window, sel_registerName("toggleFullScreen:"), IntPtr.Zero);
    }
}
