using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Windows.Forms;

namespace MelosikProApp;

static class Program
{
    public const string AppUserModelId = "MelosikPro.MusicPlayer";

    [DllImport("shell32.dll", SetLastError = true)]
    private static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string AppID);

    [STAThread]
    static void Main()
    {
        try { SetCurrentProcessExplicitAppUserModelID(AppUserModelId); } catch { }
        try { EnsureStartMenuShortcut(); } catch { }

        string logFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "melosik_debug.log");
        try
        {
            File.AppendAllText(logFile, $"[{DateTime.Now}] MelosikProApp starting...\n");
            AppDomain.CurrentDomain.UnhandledException += (s, e) =>
            {
                File.AppendAllText(logFile, $"[{DateTime.Now}] Unhandled: {e.ExceptionObject}\n");
            };
            Application.ThreadException += (s, e) =>
            {
                File.AppendAllText(logFile, $"[{DateTime.Now}] ThreadException: {e.Exception}\n");
            };
            AppDomain.CurrentDomain.ProcessExit += (s, e) =>
            {
                File.AppendAllText(logFile, $"[{DateTime.Now}] ProcessExit event! StackTrace: {Environment.StackTrace}\n");
            };

            ApplicationConfiguration.Initialize();
            File.AppendAllText(logFile, $"[{DateTime.Now}] Creating Form1...\n");
            var f = new Form1();
            File.AppendAllText(logFile, $"[{DateTime.Now}] Starting Application.Run...\n");
            Application.Run(f);
            File.AppendAllText(logFile, $"[{DateTime.Now}] Application.Run exited normally.\n");
        }
        catch (Exception ex)
        {
            File.AppendAllText(logFile, $"[{DateTime.Now}] Main Exception: {ex}\n");
        }
    }

    private static void EnsureStartMenuShortcut()
    {
        string? exePath = Process.GetCurrentProcess().MainModule?.FileName;
        if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath)) return;

        string programsDir = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        if (string.IsNullOrEmpty(programsDir)) return;

        string shortcutPath = Path.Combine(programsDir, "Melosik Pro.lnk");

        var shellLink = (IShellLinkW)new CShellLink();
        shellLink.SetPath(exePath);
        shellLink.SetWorkingDirectory(Path.GetDirectoryName(exePath) ?? AppDomain.CurrentDomain.BaseDirectory);
        shellLink.SetDescription("Melosik Pro - Custom Music Player");

        var propStore = (IPropertyStore)shellLink;
        var pkey = new PropertyKey(new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), 5); // System.AppUserModel.ID
        using (var pv = new PropVariant(AppUserModelId))
        {
            propStore.SetValue(ref pkey, pv);
            propStore.Commit();
        }

        var persistFile = (IPersistFile)shellLink;
        persistFile.Save(shortcutPath, true);
    }

    [ComImport, Guid("00021401-0000-0000-C000-000000000046"), ClassInterface(ClassInterfaceType.None)]
    private class CShellLink { }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
    private interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cchMaxPath, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cchMaxName);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cchMaxPath);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cchMaxPath);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cchIconPath, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    private interface IPropertyStore
    {
        uint GetCount(out uint cProps);
        uint GetAt(uint iProp, out PropertyKey pkey);
        uint GetValue(ref PropertyKey key, out PropVariant pv);
        uint SetValue(ref PropertyKey key, PropVariant pv);
        uint Commit();
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct PropertyKey
    {
        public Guid fmtid;
        public uint pid;
        public PropertyKey(Guid fmtid, uint pid) { this.fmtid = fmtid; this.pid = pid; }
    }

    [StructLayout(LayoutKind.Explicit)]
    private sealed class PropVariant : IDisposable
    {
        [FieldOffset(0)] private ushort vt;
        [FieldOffset(8)] private IntPtr ptr;

        public PropVariant(string value)
        {
            vt = 31; // VT_LPWSTR
            ptr = Marshal.StringToCoTaskMemUni(value);
        }

        public void Dispose()
        {
            if (ptr != IntPtr.Zero)
            {
                Marshal.FreeCoTaskMem(ptr);
                ptr = IntPtr.Zero;
            }
            vt = 0;
        }
    }
}