using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;

namespace RokuKit.App.Services;

internal static class DwmTitleBar
{
    private const int DwmwaUseImmersiveDarkMode = 20;
    private const int DwmwaCaptionColor = 35;
    private const int DwmwaTextColor = 36;

    [DllImport("dwmapi.dll", PreserveSig = true)]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    public static void ApplyObsidianDark(Window window)
    {
        var handle = new WindowInteropHelper(window).Handle;
        if (handle == IntPtr.Zero)
        {
            return;
        }

        var useDark = 1;
        _ = DwmSetWindowAttribute(handle, DwmwaUseImmersiveDarkMode, ref useDark, sizeof(int));

        // COLORREF is 0x00BBGGRR -> #0E0E0D => 0x000D0E0E, #F5F4F0 => 0x00F0F4F5
        var captionColor = 0x000D0E0E;
        var textColor = 0x00F0F4F5;
        _ = DwmSetWindowAttribute(handle, DwmwaCaptionColor, ref captionColor, sizeof(int));
        _ = DwmSetWindowAttribute(handle, DwmwaTextColor, ref textColor, sizeof(int));
    }
}
