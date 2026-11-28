using System;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Collections.Generic;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.IO.Compression;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Web.WebView2.Core;
using TagLib;
using Windows.Media;
using Windows.Media.Playback;
using Windows.Storage.Streams;

namespace MelosikProApp
{
    public partial class Form1 : Form
    {
        private WebView2 webView;
        private string currentMusicFolder = "";
        private FormWindowState windowStateBeforeFullscreen = FormWindowState.Normal;
        private Rectangle windowBoundsBeforeFullscreen = Rectangle.Empty;
        private static readonly string CoversCacheDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "MelosikProApp", "covers");

        private FileSystemWatcher folderWatcher;
        private System.Windows.Forms.Timer rescanDebounce;
        private DateTime _suppressWatcherUntil = DateTime.MinValue;
        private int _isScanning = 0;
        private const string APP_VERSION = "2.0.0";
        private static readonly string[] LocalUpdateEndpoints = new[]
        {
            "http://192.168.1.14:1245/melosik/update.json",
            "http://10.8.0.1:1245/melosik/update.json"
        };
        private int _isCheckingUpdate = 0;
        private int _isInstallingUpdate = 0;

        public class PlaybackState
        {
            public bool isPlaying { get; set; } = false;
            public string title { get; set; } = "";
            public string artist { get; set; } = "";
            public string album { get; set; } = "";
            public double duration { get; set; } = 0;
            public double currentTime { get; set; } = 0;
            public double volume { get; set; } = 1.0;
            public string? lyricsData { get; set; } = null;
            public string filePath { get; set; } = "";
            public long timestamp { get; set; } = 0;
        }

        private PlaybackState currentPlaybackState = new PlaybackState();
        private HttpListener? httpListener;
        private Thread? httpListenerThread;
        private MediaPlayer? smtcPlayer;
        private SystemMediaTransportControls? smtc;
        private string lastSmtcTrackKey = "";
        private InMemoryRandomAccessStream? lastSmtcArtStream;
        private int smtcArtSeq = 0;

        // Media keys (multimedia keyboard buttons)
        private const int WM_HOTKEY = 0x0312;
        private const uint MOD_NOREPEAT = 0x4000;
        private const uint VK_MEDIA_NEXT_TRACK = 0xB0;
        private const uint VK_MEDIA_PREV_TRACK = 0xB1;
        private const uint VK_MEDIA_STOP = 0xB2;
        private const uint VK_MEDIA_PLAY_PAUSE = 0xB3;
        private const int HOTKEY_PLAY_PAUSE = 1;
        private const int HOTKEY_NEXT = 2;
        private const int HOTKEY_PREV = 3;
        private const int HOTKEY_STOP = 4;

        [DllImport("user32.dll")]
        private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll")]
        private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        private const int SW_RESTORE = 9;
        private const int SW_SHOW = 5;

        public void BringToForeground()
        {
            try
            {
                if (this.WindowState == FormWindowState.Minimized)
                {
                    this.WindowState = FormWindowState.Normal;
                }
                this.Visible = true;
                this.Show();
                this.Activate();
                this.BringToFront();
                ShowWindow(this.Handle, SW_RESTORE);
                SetForegroundWindow(this.Handle);
            }
            catch { }
        }

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        private void ApplyDarkTitleBar()
        {
            if (this.Handle == IntPtr.Zero) return;
            try
            {
                // Dark immersive title bar (Win10 1809+ / Win11)
                int dark = 1;
                DwmSetWindowAttribute(this.Handle, 20, ref dark, sizeof(int));
                DwmSetWindowAttribute(this.Handle, 19, ref dark, sizeof(int));

                // Custom caption/text colors (Win11 22H2+) - COLORREF is 0x00BBGGRR
                int captionColor = 0x151111; // #111115 -> matches app background
                DwmSetWindowAttribute(this.Handle, 35, ref captionColor, sizeof(int));
                int textColor = 0xFFFFFF;
                DwmSetWindowAttribute(this.Handle, 36, ref textColor, sizeof(int));
            }
            catch { }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            string logFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "melosik_debug.log");
            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] OnHandleCreated: Handle = 0x{this.Handle.ToInt64():X}\n");
            RegisterHotKey(this.Handle, HOTKEY_PLAY_PAUSE, MOD_NOREPEAT, VK_MEDIA_PLAY_PAUSE);
            RegisterHotKey(this.Handle, HOTKEY_NEXT, MOD_NOREPEAT, VK_MEDIA_NEXT_TRACK);
            RegisterHotKey(this.Handle, HOTKEY_PREV, MOD_NOREPEAT, VK_MEDIA_PREV_TRACK);
            RegisterHotKey(this.Handle, HOTKEY_STOP, MOD_NOREPEAT, VK_MEDIA_STOP);
            ApplyDarkTitleBar();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            string logFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "melosik_debug.log");
            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] OnFormClosed! CloseReason = {e.CloseReason}\n");
            UnregisterHotKey(this.Handle, HOTKEY_PLAY_PAUSE);
            UnregisterHotKey(this.Handle, HOTKEY_NEXT);
            UnregisterHotKey(this.Handle, HOTKEY_PREV);
            UnregisterHotKey(this.Handle, HOTKEY_STOP);
            try { folderWatcher?.Dispose(); folderWatcher = null; } catch { }
            try { rescanDebounce?.Dispose(); rescanDebounce = null; } catch { }
            try { smtcPlayer?.Dispose(); smtcPlayer = null; } catch { }
            try { lastSmtcArtStream?.Dispose(); lastSmtcArtStream = null; } catch { }
            StopRemoteHttpServer();
            base.OnFormClosed(e);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY)
            {
                string cmd = null;
                switch (m.WParam.ToInt32())
                {
                    case HOTKEY_PLAY_PAUSE: cmd = "MEDIA_PLAY_PAUSE"; break;
                    case HOTKEY_NEXT: cmd = "MEDIA_NEXT"; break;
                    case HOTKEY_PREV: cmd = "MEDIA_PREV"; break;
                    case HOTKEY_STOP: cmd = "MEDIA_STOP"; break;
                }
                if (cmd != null)
                {
                    try
                    {
                        webView?.CoreWebView2?.PostWebMessageAsString(cmd);
                    }
                    catch { }
                    return;
                }
            }
            base.WndProc(ref m);
        }

        private string SettingsFile => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "MelosikPro", "music_folder.txt");

        public Form1()
        {
            string logFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "melosik_debug.log");
            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] Form1 constructor enter...\n");
            InitializeComponent();
            this.Text = "Melosik Pro - Custom Music Player";
            this.Width = 1280;
            this.Height = 820;
            this.StartPosition = FormStartPosition.CenterScreen;
            this.MaximizedBounds = Rectangle.Empty;
            this.BackColor = System.Drawing.Color.FromArgb(17, 17, 21);

            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] Loading saved music folder...\n");
            LoadSavedMusicFolder();
            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] Initializing WebView...\n");
            InitializeWebView();
            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] Starting remote HTTP server...\n");
            StartRemoteHttpServer();
            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] Form1 constructor exit.\n");
        }

        private void StartRemoteHttpServer()
        {
            try
            {
                httpListener = new HttpListener();
                httpListener.Prefixes.Add("http://127.0.0.1:5056/");
                httpListener.Start();
                httpListenerThread = new Thread(ListenHttpRequests) { IsBackground = true };
                httpListenerThread.Start();
            }
            catch { }
        }

        private void StopRemoteHttpServer()
        {
            try
            {
                httpListener?.Stop();
                httpListener?.Close();
                httpListener = null;
            }
            catch { }
        }

        private void ListenHttpRequests()
        {
            while (httpListener != null && httpListener.IsListening)
            {
                try
                {
                    var ctx = httpListener.GetContext();
                    ThreadPool.QueueUserWorkItem(_ => HandleHttpRequest(ctx));
                }
                catch { break; }
            }
        }

        private void HandleHttpRequest(HttpListenerContext ctx)
        {
            try
            {
                var req = ctx.Request;
                var res = ctx.Response;

                res.Headers.Add("Access-Control-Allow-Origin", "*");
                res.Headers.Add("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
                res.Headers.Add("Access-Control-Allow-Headers", "*");

                if (req.HttpMethod == "OPTIONS")
                {
                    res.StatusCode = 200;
                    res.Close();
                    return;
                }

                string path = req.Url?.AbsolutePath ?? "";
                if (path == "/api/status" && req.HttpMethod == "GET")
                {
                    res.ContentType = "application/json; charset=utf-8";
                    byte[] b = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(currentPlaybackState));
                    res.ContentLength64 = b.Length;
                    res.OutputStream.Write(b, 0, b.Length);
                    res.Close();
                    return;
                }
                else if (path == "/api/play" && req.HttpMethod == "POST")
                {
                    using var reader = new StreamReader(req.InputStream, req.ContentEncoding);
                    string body = reader.ReadToEnd();
                    using var doc = JsonDocument.Parse(body);
                    string? fp = doc.RootElement.TryGetProperty("filePath", out var p) ? p.GetString() : null;
                    string? title = doc.RootElement.TryGetProperty("title", out var t) ? t.GetString() : null;

                    this.Invoke((MethodInvoker)delegate
                    {
                        try
                        {
                            BringToForeground();
                            webView?.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new
                            {
                                type = "PLAY_SONG",
                                filePath = fp ?? "",
                                title = title ?? ""
                            }));
                        }
                        catch { }
                    });

                    res.ContentType = "application/json; charset=utf-8";
                    byte[] b = Encoding.UTF8.GetBytes("{\"status\":\"success\"}");
                    res.ContentLength64 = b.Length;
                    res.OutputStream.Write(b, 0, b.Length);
                    res.Close();
                    return;
                }
                else if (path == "/api/show")
                {
                    this.Invoke((MethodInvoker)delegate
                    {
                        BringToForeground();
                    });

                    res.ContentType = "application/json; charset=utf-8";
                    byte[] b = Encoding.UTF8.GetBytes("{\"status\":\"success\"}");
                    res.ContentLength64 = b.Length;
                    res.OutputStream.Write(b, 0, b.Length);
                    res.Close();
                    return;
                }
                else if (path == "/api/control" && req.HttpMethod == "POST")
                {
                    using var reader = new StreamReader(req.InputStream, req.ContentEncoding);
                    string body = reader.ReadToEnd();
                    using var doc = JsonDocument.Parse(body);
                    string action = doc.RootElement.TryGetProperty("action", out var a) ? (a.GetString() ?? "") : "";
                    double? val = doc.RootElement.TryGetProperty("value", out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : null;

                    this.Invoke((MethodInvoker)delegate
                    {
                        try
                        {
                            if (action == "play_pause") webView?.CoreWebView2?.PostWebMessageAsString("MEDIA_PLAY_PAUSE");
                            else if (action == "next") webView?.CoreWebView2?.PostWebMessageAsString("MEDIA_NEXT");
                            else if (action == "prev") webView?.CoreWebView2?.PostWebMessageAsString("MEDIA_PREV");
                            else if (action == "seek" && val.HasValue)
                            {
                                webView?.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "SEEK", time = val.Value }));
                            }
                            else if (action == "volume" && val.HasValue)
                            {
                                webView?.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "SET_VOLUME", volume = val.Value }));
                            }
                        }
                        catch { }
                    });

                    res.ContentType = "application/json; charset=utf-8";
                    byte[] b = Encoding.UTF8.GetBytes("{\"status\":\"success\"}");
                    res.ContentLength64 = b.Length;
                    res.OutputStream.Write(b, 0, b.Length);
                    res.Close();
                    return;
                }

                res.StatusCode = 404;
                res.Close();
            }
            catch
            {
                try { ctx.Response.Close(); } catch { }
            }
        }

        private void LoadSavedMusicFolder()
        {
            try
            {
                if (System.IO.File.Exists(SettingsFile))
                {
                    string saved = System.IO.File.ReadAllText(SettingsFile).Trim();
                    if (!string.IsNullOrEmpty(saved) && Directory.Exists(saved))
                    {
                        currentMusicFolder = saved;
                        return;
                    }
                }

                // Default auto-detect candidates
                string desktopFolder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Desktop), "Folders", "spotfiy songs");
                if (Directory.Exists(desktopFolder))
                {
                    currentMusicFolder = desktopFolder;
                    SaveMusicFolder(desktopFolder);
                    return;
                }

                string desktopFolder2 = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Desktop), "spotfiy songs");
                if (Directory.Exists(desktopFolder2))
                {
                    currentMusicFolder = desktopFolder2;
                    SaveMusicFolder(desktopFolder2);
                    return;
                }

                string myMusic = Environment.GetFolderPath(Environment.SpecialFolder.MyMusic);
                if (Directory.Exists(myMusic))
                {
                    currentMusicFolder = myMusic;
                }
            }
            catch { }
        }

        private void SaveMusicFolder(string folder)
        {
            try
            {
                string dir = Path.GetDirectoryName(SettingsFile);
                if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                System.IO.File.WriteAllText(SettingsFile, folder);
            }
            catch { }
        }

        private void EnterFullscreen()
        {
            try
            {
                windowStateBeforeFullscreen = this.WindowState;
                if (this.WindowState == FormWindowState.Normal)
                {
                    windowBoundsBeforeFullscreen = this.Bounds;
                }
                else if (this.RestoreBounds.Width > 0 && this.RestoreBounds.Height > 0)
                {
                    windowBoundsBeforeFullscreen = this.RestoreBounds;
                }

                var screen = Screen.FromHandle(this.Handle);
                this.MaximizedBounds = Rectangle.Empty;
                this.WindowState = FormWindowState.Normal;
                this.FormBorderStyle = FormBorderStyle.None;
                this.SetBounds(screen.Bounds.X, screen.Bounds.Y, screen.Bounds.Width, screen.Bounds.Height);
                this.ApplyDarkTitleBar();
            }
            catch { }
        }

        private void ExitFullscreen()
        {
            try
            {
                this.FormBorderStyle = FormBorderStyle.Sizable;
                this.MaximizedBounds = Rectangle.Empty;

                if (windowStateBeforeFullscreen == FormWindowState.Maximized)
                {
                    this.WindowState = FormWindowState.Maximized;
                }
                else
                {
                    this.WindowState = FormWindowState.Normal;
                    if (!windowBoundsBeforeFullscreen.IsEmpty)
                    {
                        this.SetBounds(windowBoundsBeforeFullscreen.X, windowBoundsBeforeFullscreen.Y, windowBoundsBeforeFullscreen.Width, windowBoundsBeforeFullscreen.Height);
                    }
                }

                this.ApplyDarkTitleBar();
                bool visible = false;
                foreach (Screen sc in Screen.AllScreens)
                {
                    if (sc.WorkingArea.IntersectsWith(this.Bounds)) { visible = true; break; }
                }
                if (!visible) this.CenterToScreen();
            }
            catch { }
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            string logFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "melosik_debug.log");
            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] OnShown enter! Visible = {this.Visible}, Bounds = {this.Bounds}\n");
            BringToForeground();
            ApplyDarkTitleBar();

            if (!string.IsNullOrEmpty(currentMusicFolder) && Directory.Exists(currentMusicFolder))
            {
                ScanAndSendFolderSongs(currentMusicFolder);
                StartFolderWatcher(currentMusicFolder);
            }
            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] OnShown exit.\n");
        }

        private async void InitializeWebView()
        {
            string logFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "melosik_debug.log");
            System.IO.File.AppendAllText(logFile, $"[{DateTime.Now}] InitializeWebView enter...\n");
            webView = new WebView2
            {
                Dock = DockStyle.Fill
            };
            this.Controls.Add(webView);

            try
            {
                var options = new CoreWebView2EnvironmentOptions("--autoplay-policy=no-user-gesture-required --disable-features=HardwareMediaKeyHandling,MediaSessionService");
                string userDataFolder = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "MelosikPro",
                    "WebView2Profile"
                );
                if (!Directory.Exists(userDataFolder)) Directory.CreateDirectory(userDataFolder);

                CoreWebView2Environment env;
                try
                {
                    env = await CoreWebView2Environment.CreateAsync(null, userDataFolder, options);
                }
                catch
                {
                    string fallbackFolder = Path.Combine(userDataFolder, Guid.NewGuid().ToString("N").Substring(0, 8));
                    env = await CoreWebView2Environment.CreateAsync(null, fallbackFolder, options);
                }

                await webView.EnsureCoreWebView2Async(env);

                webView.CoreWebView2.AddWebResourceRequestedFilter("https://localfile.local/*", CoreWebView2WebResourceContext.All);
                webView.CoreWebView2.WebResourceRequested += OnWebResourceRequested;
                webView.CoreWebView2.WebMessageReceived += OnWebMessageReceived;
                InitNativeSMTC();

                string wwwrootPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wwwroot");
                if (!Directory.Exists(wwwrootPath))
                {
                    wwwrootPath = Path.Combine(Directory.GetCurrentDirectory(), "wwwroot");
                }

                webView.CoreWebView2.SetVirtualHostNameToFolderMapping(
                    "melosik.local",
                    wwwrootPath,
                    CoreWebView2HostResourceAccessKind.Allow
                );

                try
                {
                    Directory.CreateDirectory(CoversCacheDir);
                    webView.CoreWebView2.SetVirtualHostNameToFolderMapping(
                        "covers.local",
                        CoversCacheDir,
                        CoreWebView2HostResourceAccessKind.Allow
                    );
                }
                catch { }

                webView.CoreWebView2.DOMContentLoaded += (s, e) =>
                {
                    if (!string.IsNullOrEmpty(currentMusicFolder) && Directory.Exists(currentMusicFolder))
                    {
                        ScanAndSendFolderSongs(currentMusicFolder);
                    }
                };

                webView.CoreWebView2.Navigate("https://melosik.local/index.html");
            }
            catch (Exception ex)
            {
                MessageBox.Show("WebView2 Initialization Error: " + ex.Message);
            }
        }

        private void OnWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs args)
        {
            try
            {
                var uri = new Uri(args.Request.Uri);
                var query = System.Web.HttpUtility.ParseQueryString(uri.Query);
                string filePath = query["path"];

                if (!string.IsNullOrEmpty(filePath) && System.IO.File.Exists(filePath))
                {
                    var fi = new FileInfo(filePath);
                    long fileSize = fi.Length;
                    string ext = Path.GetExtension(filePath).ToLower();
                    string mime = ext switch
                    {
                        ".mp3" => "audio/mpeg",
                        ".wav" => "audio/wav",
                        ".flac" => "audio/flac",
                        ".m4a" => "audio/mp4",
                        ".ogg" => "audio/ogg",
                        _ => "application/octet-stream"
                    };

                    // Chromium's media pipeline always sends byte-range requests;
                    // answering them properly lets playback/metadata start immediately
                    // instead of streaming the whole file as one 200 response.
                    long start = 0;
                    long end = fileSize - 1;
                    bool isRange = false;
                    string rangeHeader = args.Request.Headers.GetHeader("Range");
                    if (!string.IsNullOrEmpty(rangeHeader) && rangeHeader.StartsWith("bytes="))
                    {
                        string[] parts = rangeHeader.Substring(6).Split('-');
                        if (long.TryParse(parts[0], out long s) && s >= 0)
                        {
                            start = s;
                            isRange = true;
                        }
                        if (parts.Length > 1 && long.TryParse(parts[1], out long e) && e >= start && e < fileSize)
                            end = e;
                        if (start >= fileSize)
                        {
                            args.Response = webView.CoreWebView2.Environment.CreateWebResourceResponse(
                                new MemoryStream(), 416, "Range Not Satisfiable",
                                $"Content-Type: {mime}\r\nContent-Range: bytes */{fileSize}");
                            return;
                        }
                    }

                    long lengthToRead = end - start + 1;
                    var rawStream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
                    if (start > 0) rawStream.Seek(start, SeekOrigin.Begin);
                    var boundedStream = new BoundedStream(rawStream, lengthToRead);

                    string headers = $"Content-Type: {mime}\r\n" +
                                     "Access-Control-Allow-Origin: *\r\n" +
                                     $"Content-Length: {lengthToRead}\r\n" +
                                     "Accept-Ranges: bytes";
                    if (isRange)
                        headers += $"\r\nContent-Range: bytes {start}-{end}/{fileSize}";

                    args.Response = webView.CoreWebView2.Environment.CreateWebResourceResponse(
                        boundedStream,
                        isRange ? 206 : 200,
                        isRange ? "Partial Content" : "OK",
                        headers
                    );
                }
            }
            catch { }
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs args)
        {
            try
            {
                string message = args.TryGetWebMessageAsString();
                if (message == "SCAN_SPOTIFY_FOLDER")
                {
                    if (string.IsNullOrEmpty(currentMusicFolder) || !Directory.Exists(currentMusicFolder))
                    {
                        LoadSavedMusicFolder();
                    }
                    if (!string.IsNullOrEmpty(currentMusicFolder) && Directory.Exists(currentMusicFolder))
                    {
                        StartFolderWatcher(currentMusicFolder);
                        RescanAndSendFolderSongs(currentMusicFolder);
                    }
                }
                else if (message == "OPEN_FOLDER_PICKER")
                {
                    using (FolderBrowserDialog dialog = new FolderBrowserDialog())
                    {
                        if (dialog.ShowDialog() == DialogResult.OK)
                        {
                            currentMusicFolder = dialog.SelectedPath;
                            SaveMusicFolder(currentMusicFolder);
                            StartFolderWatcher(currentMusicFolder);
                            RescanAndSendFolderSongs(currentMusicFolder);
                        }
                    }
                }
                else if (message == "CLEAR_FOLDER_PATH")
                {
                    try
                    {
                        folderWatcher?.Dispose();
                        folderWatcher = null;
                        currentMusicFolder = "";
                        if (System.IO.File.Exists(SettingsFile))
                        {
                            System.IO.File.Delete(SettingsFile);
                        }
                        if (System.IO.File.Exists(CacheFile))
                        {
                            System.IO.File.Delete(CacheFile);
                        }
                    }
                    catch { }
                }
                else if (message == "ENTER_FULLSCREEN")
                {
                    this.Invoke((MethodInvoker)EnterFullscreen);
                }
                else if (message == "EXIT_FULLSCREEN")
                {
                    this.Invoke((MethodInvoker)ExitFullscreen);
                }
                else if (message == "OPEN_LYRICS_PICKER")
                {
                    using (OpenFileDialog dialog = new OpenFileDialog())
                    {
                        dialog.Filter = "Lyrics Files (*.lrc;*.txt)|*.lrc;*.txt|All Files (*.*)|*.*";
                        if (dialog.ShowDialog() == DialogResult.OK)
                        {
                            string content = System.IO.File.ReadAllText(dialog.FileName);
                            var payload = new
                            {
                                type = "LYRICS_FILE_SELECTED",
                                lyricsData = content
                            };
                            webView.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(payload));
                        }
                    }
                }
                else if (!string.IsNullOrEmpty(message) && message.TrimStart().StartsWith("{"))
                {
                    try
                    {
                        using var doc = JsonDocument.Parse(message);
                        var root = doc.RootElement;
                        if (root.TryGetProperty("type", out var typeProp))
                        {
                            string? typeStr = typeProp.GetString();
                            if (typeStr == "SCAN_SPOTIFY_FOLDER")
                            {
                                string? fp = null;
                                if (root.TryGetProperty("folderPath", out var fpProp))
                                {
                                    fp = fpProp.GetString();
                                }
                                if (!string.IsNullOrEmpty(fp) && Directory.Exists(fp))
                                {
                                    currentMusicFolder = fp;
                                    SaveMusicFolder(currentMusicFolder);
                                }
                                else if (string.IsNullOrEmpty(currentMusicFolder) || !Directory.Exists(currentMusicFolder))
                                {
                                    LoadSavedMusicFolder();
                                }

                                if (!string.IsNullOrEmpty(currentMusicFolder) && Directory.Exists(currentMusicFolder))
                                {
                                    StartFolderWatcher(currentMusicFolder);
                                    RescanAndSendFolderSongs(currentMusicFolder);
                                }
                            }
                            else if (typeStr == "SAVE_LYRICS_FILE")
                            {
                                if (root.TryGetProperty("filePath", out var fpProp) &&
                                    root.TryGetProperty("lyricsData", out var ldProp))
                                {
                                    string fp = fpProp.GetString();
                                    string ld = ldProp.GetString();
                                    if (!string.IsNullOrEmpty(fp) && ld != null)
                                    {
                                        string lrcPath = Path.ChangeExtension(fp, ".lrc");
                                        if (!System.IO.File.Exists(lrcPath) || System.IO.File.ReadAllText(lrcPath, System.Text.Encoding.UTF8) != ld)
                                        {
                                            _suppressWatcherUntil = DateTime.UtcNow.AddSeconds(4);
                                            System.IO.File.WriteAllText(lrcPath, ld, System.Text.Encoding.UTF8);
                                        }
                                    }
                                }
                            }
                            else if (typeStr == "SAVE_LYRICS_BATCH")
                            {
                                if (root.TryGetProperty("items", out var itemsProp) && itemsProp.ValueKind == JsonValueKind.Array)
                                {
                                    foreach (var item in itemsProp.EnumerateArray())
                                    {
                                        if (item.TryGetProperty("filePath", out var ifpProp) &&
                                            item.TryGetProperty("lyricsData", out var ildProp))
                                        {
                                            string ifp = ifpProp.GetString();
                                            string ild = ildProp.GetString();
                                            if (!string.IsNullOrEmpty(ifp) && ild != null)
                                            {
                                                string ilrcPath = Path.ChangeExtension(ifp, ".lrc");
                                                if (!System.IO.File.Exists(ilrcPath) || System.IO.File.ReadAllText(ilrcPath, System.Text.Encoding.UTF8) != ild)
                                                {
                                                    _suppressWatcherUntil = DateTime.UtcNow.AddSeconds(4);
                                                    System.IO.File.WriteAllText(ilrcPath, ild, System.Text.Encoding.UTF8);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            else if (typeStr == "CHECK_TRACK_LYRICS")
                            {
                                if (root.TryGetProperty("filePath", out var fpProp) && root.TryGetProperty("songId", out var idProp))
                                {
                                    string? fp = fpProp.GetString();
                                    int songId = idProp.GetInt32();
                                    if (!string.IsNullOrEmpty(fp))
                                    {
                                        string lrc = Path.ChangeExtension(fp, ".lrc");
                                        string txt = Path.ChangeExtension(fp, ".txt");
                                        string? content = null;
                                        if (System.IO.File.Exists(lrc)) { try { content = System.IO.File.ReadAllText(lrc); } catch { } }
                                        else if (System.IO.File.Exists(txt)) { try { content = System.IO.File.ReadAllText(txt); } catch { } }
                                        if (!string.IsNullOrEmpty(content))
                                        {
                                            var resp = new
                                            {
                                                type = "TRACK_LYRICS_FOUND",
                                                songId = songId,
                                                lyricsData = content
                                            };
                                            webView?.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(resp));
                                        }
                                    }
                                }
                            }
                            else if (typeStr == "PLAYBACK_UPDATE")
                            {
                                currentPlaybackState.isPlaying = root.TryGetProperty("isPlaying", out var ipProp) && ipProp.GetBoolean();
                                currentPlaybackState.title = root.TryGetProperty("title", out var titProp) ? (titProp.GetString() ?? "") : "";
                                currentPlaybackState.artist = root.TryGetProperty("artist", out var artProp) ? (artProp.GetString() ?? "") : "";
                                currentPlaybackState.album = root.TryGetProperty("album", out var albProp) ? (albProp.GetString() ?? "") : "";
                                currentPlaybackState.filePath = root.TryGetProperty("filePath", out var fpProp2) ? (fpProp2.GetString() ?? "") : "";
                                currentPlaybackState.duration = root.TryGetProperty("duration", out var durProp) && durProp.ValueKind == JsonValueKind.Number ? durProp.GetDouble() : 0;
                                currentPlaybackState.currentTime = root.TryGetProperty("currentTime", out var ctProp) && ctProp.ValueKind == JsonValueKind.Number ? ctProp.GetDouble() : 0;
                                currentPlaybackState.volume = root.TryGetProperty("volume", out var volProp) && volProp.ValueKind == JsonValueKind.Number ? volProp.GetDouble() : 1.0;
                                currentPlaybackState.lyricsData = root.TryGetProperty("lyricsData", out var lyrProp) ? lyrProp.GetString() : null;
                                currentPlaybackState.timestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                                UpdateNativeSMTC();
                            }
                            else if (typeStr == "CHECK_UPDATES")
                            {
                                string? publicUrl = root.TryGetProperty("publicUrl", out var puProp) ? puProp.GetString() : null;
                                bool manual = root.TryGetProperty("manual", out var manProp) && manProp.GetBoolean();
                                _ = CheckForUpdatesAsync(publicUrl, manual);
                            }
                            else if (typeStr == "DOWNLOAD_TRACK")
                            {
                                string url = root.TryGetProperty("url", out var urlProp) ? (urlProp.GetString() ?? "") : "";
                                string source = root.TryGetProperty("source", out var srcProp) ? (srcProp.GetString() ?? "youtube") : "youtube";
                                string format = root.TryGetProperty("format", out var fmtProp) ? (fmtProp.GetString() ?? "mp3") : "mp3";
                                string folder = root.TryGetProperty("folderPath", out var fpDlProp) ? (fpDlProp.GetString() ?? "") : "";
                                if (string.IsNullOrWhiteSpace(folder)) folder = currentMusicFolder;
                                _ = DownloadTrackAsync(url, source, format, folder);
                            }
                            else if (typeStr == "IMPORT_FROM_SHARE")
                            {
                                string url = root.TryGetProperty("url", out var urlProp) ? (urlProp.GetString() ?? "") : "";
                                string folder = root.TryGetProperty("folderPath", out var fpImpProp) ? (fpImpProp.GetString() ?? "") : "";
                                bool skipExisting = !root.TryGetProperty("skipExisting", out var skipProp) || skipProp.GetBoolean();
                                if (string.IsNullOrWhiteSpace(folder)) folder = currentMusicFolder;
                                _ = ImportFromShareServerAsync(url, folder, skipExisting);
                            }
                            else if (typeStr == "CANCEL_IMPORT_SHARE")
                            {
                                try { _importCts?.Cancel(); } catch { }
                            }
                            else if (typeStr == "INSTALL_UPDATE")
                            {
                                string? dlUrl = root.TryGetProperty("downloadUrl", out var dlProp) ? dlProp.GetString() : null;
                                string ver = root.TryGetProperty("version", out var vProp) ? (vProp.GetString() ?? "") : "";
                                if (!string.IsNullOrWhiteSpace(dlUrl))
                                {
                                    _ = InstallUpdateAsync(dlUrl, ver);
                                }
                            }
                        }
                    }
                    catch { }
                }
            }
            catch { }
        }

        public class SongItem
        {
            public string filePath { get; set; } = "";
            public long fileWriteTicks { get; set; }
            public string title { get; set; } = "";
            public string artist { get; set; } = "Unknown Artist";
            public string album { get; set; } = "Spotify Songs";
            public string year { get; set; } = "2024";
            public string genre { get; set; } = "";
            public double duration { get; set; }
            public string? coverArt { get; set; }
            public string? lyricsData { get; set; }
            public string fileUrl { get; set; } = "";
            public long createdAt { get; set; }
        }

        private class NativeSongsPayload
        {
            public string type { get; set; } = "NATIVE_SONGS_LOADED";
            public string folderPath { get; set; } = "";
            public List<SongItem> songs { get; set; } = new List<SongItem>();
        }

        private class SongsCacheContainer
        {
            public string key { get; set; } = "";
            public string payload { get; set; } = "";
        }

        private string CacheFile => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "MelosikPro", "songs_cache.json");

        private void ScanAndSendFolderSongs(string folderPath)
        {
            if (!Directory.Exists(folderPath)) return;
            try
            {
                string cacheKey = "v4|" + folderPath;
                string? cached = TryReadCache(cacheKey);
                if (!string.IsNullOrEmpty(cached))
                {
                    try { webView?.CoreWebView2?.PostWebMessageAsJson(cached); } catch { }
                    return;
                }
                ScanAndSendFolderSongsAsync(folderPath, cacheKey);
            }
            catch { }
        }

        private void RescanAndSendFolderSongs(string folderPath)
        {
            if (!Directory.Exists(folderPath)) return;
            try
            {
                ScanAndSendFolderSongsAsync(folderPath, "v4|" + folderPath);
            }
            catch { }
        }

        private void ScanAndSendFolderSongsAsync(string folderPath, string cacheKey)
        {
            if (System.Threading.Interlocked.CompareExchange(ref _isScanning, 1, 0) != 0) return;
            // Parse tags off the UI thread so the window never freezes during a scan
            Task.Run(() =>
            {
                try
                {
                    var songList = BuildSongList(folderPath, (processed, total, currentFile) =>
                    {
                        int percent = total > 0 ? (int)((processed / (double)total) * 100) : 100;
                        string progressPayload = JsonSerializer.Serialize(new
                        {
                            type = "NATIVE_SCAN_PROGRESS",
                            processed = processed,
                            total = total,
                            percent = percent,
                            currentFile = currentFile
                        });
                        this.Invoke((MethodInvoker)delegate
                        {
                            try { webView?.CoreWebView2?.PostWebMessageAsJson(progressPayload); } catch { }
                        });
                    });

                    string payload = JsonSerializer.Serialize(new NativeSongsPayload
                    {
                        type = "NATIVE_SONGS_LOADED",
                        folderPath = folderPath,
                        songs = songList
                    });
                    WriteCache(cacheKey, payload);
                    this.Invoke((MethodInvoker)delegate
                    {
                        try { webView?.CoreWebView2?.PostWebMessageAsJson(payload); } catch { }
                    });
                }
                finally
                {
                    System.Threading.Interlocked.Exchange(ref _isScanning, 0);
                }
            });
        }

        private string? TryReadCache(string cacheKey)
        {
            try
            {
                if (!System.IO.File.Exists(CacheFile)) return null;
                var container = JsonSerializer.Deserialize<SongsCacheContainer>(System.IO.File.ReadAllText(CacheFile));
                if (container != null && container.key == cacheKey && !string.IsNullOrEmpty(container.payload)) return container.payload;
            }
            catch { }
            return null;
        }

        private void WriteCache(string cacheKey, string payload)
        {
            try
            {
                string? dir = Path.GetDirectoryName(CacheFile);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                System.IO.File.WriteAllText(CacheFile, JsonSerializer.Serialize(new SongsCacheContainer { key = cacheKey, payload = payload }));
            }
            catch { }
        }

        private void StartFolderWatcher(string folderPath)
        {
            try
            {
                folderWatcher?.Dispose();
                folderWatcher = null;
                if (!Directory.Exists(folderPath)) return;

                folderWatcher = new FileSystemWatcher(folderPath)
                {
                    IncludeSubdirectories = true,
                    NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite,
                    EnableRaisingEvents = true
                };
                folderWatcher.Created += OnMusicFolderChanged;
                folderWatcher.Deleted += OnMusicFolderChanged;
                folderWatcher.Renamed += OnMusicFolderChanged;
                folderWatcher.Changed += OnMusicFolderChanged;
            }
            catch { }
        }

        private void OnMusicFolderChanged(object sender, FileSystemEventArgs e)
        {
            try
            {
                if (DateTime.UtcNow < _suppressWatcherUntil) return;
                string ext = Path.GetExtension(e.FullPath).ToLower();
                if (ext != ".mp3" && ext != ".wav" && ext != ".flac" && ext != ".m4a" && ext != ".ogg" && ext != ".lrc" && ext != ".txt") return;
                if (this.IsDisposed) return;
                this.Invoke((MethodInvoker)ScheduleDebouncedRescan);
            }
            catch { }
        }

        private void ScheduleDebouncedRescan()
        {
            try
            {
                if (rescanDebounce == null)
                {
                    rescanDebounce = new System.Windows.Forms.Timer { Interval = 2500 };
                    rescanDebounce.Tick += (s, e) =>
                    {
                        rescanDebounce.Stop();
                        RescanAndSendFolderSongs(currentMusicFolder);
                    };
                }
                rescanDebounce.Stop();
                rescanDebounce.Start();
            }
            catch { }
        }

        private static string? OptimizeCoverArt(byte[]? rawData)
        {
            if (rawData == null || rawData.Length == 0) return null;
            try
            {
                Directory.CreateDirectory(CoversCacheDir);
                byte[] hashBytes = System.Security.Cryptography.SHA256.HashData(rawData);
                string hashName = Convert.ToHexString(hashBytes, 0, 10).ToLowerInvariant() + ".jpg";
                string thumbPath = Path.Combine(CoversCacheDir, hashName);

                if (!System.IO.File.Exists(thumbPath))
                {
                    if (rawData.Length <= 55 * 1024)
                    {
                        System.IO.File.WriteAllBytes(thumbPath, rawData);
                    }
                    else
                    {
                        using var ms = new MemoryStream(rawData);
                        using var orig = Image.FromStream(ms);
                        int maxDim = 260;
                        int w = orig.Width;
                        int h = orig.Height;
                        if (w <= 0 || h <= 0) return null;

                        if (w > maxDim || h > maxDim)
                        {
                            if (w > h)
                            {
                                h = Math.Max(1, (int)((double)h / w * maxDim));
                                w = maxDim;
                            }
                            else
                            {
                                w = Math.Max(1, (int)((double)w / h * maxDim));
                                h = maxDim;
                            }
                        }

                        using var thumb = new Bitmap(w, h);
                        using (var g = Graphics.FromImage(thumb))
                        {
                            g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
                            g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                            g.DrawImage(orig, 0, 0, w, h);
                        }

                        var encoder = ImageCodecInfo.GetImageEncoders().FirstOrDefault(c => c.FormatID == ImageFormat.Jpeg.Guid);
                        if (encoder != null)
                        {
                            using var encParams = new EncoderParameters(1);
                            encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 80L);
                            thumb.Save(thumbPath, encoder, encParams);
                        }
                        else
                        {
                            thumb.Save(thumbPath, ImageFormat.Jpeg);
                        }
                    }
                }
                return $"https://covers.local/{hashName}";
            }
            catch
            {
                return null;
            }
        }

        private List<SongItem> BuildSongList(string folderPath, Action<int, int, string>? onProgress = null)
        {
            var songList = new List<SongItem>();
            try
            {
                // 1. Load existing cache into a lookup dictionary
                var cachedMap = new Dictionary<string, SongItem>(StringComparer.OrdinalIgnoreCase);
                try
                {
                    if (System.IO.File.Exists(CacheFile))
                    {
                        var container = JsonSerializer.Deserialize<SongsCacheContainer>(System.IO.File.ReadAllText(CacheFile));
                        if (container != null && !string.IsNullOrEmpty(container.payload))
                        {
                            var parsed = JsonSerializer.Deserialize<NativeSongsPayload>(container.payload);
                            if (parsed?.songs != null)
                            {
                                foreach (var item in parsed.songs)
                                {
                                    if (!string.IsNullOrEmpty(item.filePath) && !cachedMap.ContainsKey(item.filePath))
                                    {
                                        cachedMap[item.filePath] = item;
                                    }
                                }
                            }
                        }
                    }
                }
                catch { }

                // 2. Discover all audio files in the folder
                var allFiles = Directory.GetFiles(folderPath, "*.*", SearchOption.AllDirectories);
                var songFiles = allFiles.Where(file =>
                {
                    string ext = Path.GetExtension(file).ToLower();
                    return ext == ".mp3" || ext == ".wav" || ext == ".flac" || ext == ".m4a" || ext == ".ogg";
                }).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();

                int total = songFiles.Length;
                int processed = 0;

                if (total == 0)
                {
                    onProgress?.Invoke(0, 0, "");
                    return songList;
                }

                // 3. Incrementally build song list using cache where possible
                long lastProgressTime = DateTime.UtcNow.Ticks;

                foreach (var file in songFiles)
                {
                    try
                    {
                        var fi = new FileInfo(file);
                        long currentTicks = fi.LastWriteTimeUtc.Ticks;

                        // Check if file is unchanged in cache
                        if (cachedMap.TryGetValue(file, out var cached) &&
                            cached != null &&
                            cached.fileWriteTicks == currentTicks &&
                            !string.IsNullOrEmpty(cached.title) &&
                            cached.duration > 0)
                        {
                            // Always ensure .lrc or .txt is loaded even if audio file was already cached
                            string lrcFileCached = Path.ChangeExtension(file, ".lrc");
                            string txtFileCached = Path.ChangeExtension(file, ".txt");
                            if (System.IO.File.Exists(lrcFileCached))
                            {
                                try { cached.lyricsData = System.IO.File.ReadAllText(lrcFileCached); } catch { }
                            }
                            else if (System.IO.File.Exists(txtFileCached))
                            {
                                try { cached.lyricsData = System.IO.File.ReadAllText(txtFileCached); } catch { }
                            }

                            // Convert legacy Base64 coverArt to lightweight covers.local file URL
                            if (!string.IsNullOrEmpty(cached.coverArt) && cached.coverArt.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
                            {
                                int commaIdx = cached.coverArt.IndexOf(',');
                                if (commaIdx > 0)
                                {
                                    try
                                    {
                                        byte[] raw = Convert.FromBase64String(cached.coverArt.Substring(commaIdx + 1));
                                        cached.coverArt = OptimizeCoverArt(raw);
                                    }
                                    catch { cached.coverArt = null; }
                                }
                            }

                            songList.Add(cached);
                            processed++;
                            long now = DateTime.UtcNow.Ticks;
                            if (onProgress != null && (processed == total || (now - lastProgressTime) > TimeSpan.FromMilliseconds(100).Ticks))
                            {
                                lastProgressTime = now;
                                onProgress(processed, total, Path.GetFileName(file));
                            }
                            continue;
                        }

                        // Otherwise read file metadata (new or modified file)
                        string fileName = Path.GetFileNameWithoutExtension(file);
                        string streamUrl = $"https://localfile.local/?path={Uri.EscapeDataString(file)}";

                        string title = fileName;
                        string artist = "Unknown Artist";
                        string album = "Spotify Songs";
                        string year = "2024";
                        string genre = "";
                        string? coverArt = null;
                        double duration = 0;
                        string? embeddedLyrics = null;

                        // Safe TagLib reading with retry if file is currently being copied
                        for (int attempt = 0; attempt < 3; attempt++)
                        {
                            try
                            {
                                using var tfile = TagLib.File.Create(file);
                                if (!string.IsNullOrWhiteSpace(tfile.Tag.Title)) title = tfile.Tag.Title;
                                if (!string.IsNullOrWhiteSpace(tfile.Tag.FirstPerformer)) artist = tfile.Tag.FirstPerformer;
                                if (!string.IsNullOrWhiteSpace(tfile.Tag.Album)) album = tfile.Tag.Album;
                                if (tfile.Tag.Year > 0) year = tfile.Tag.Year.ToString();
                                if (tfile.Tag.Genres != null && tfile.Tag.Genres.Length > 0 &&
                                    !string.IsNullOrWhiteSpace(tfile.Tag.Genres[0])) genre = tfile.Tag.Genres[0];
                                if (!string.IsNullOrWhiteSpace(tfile.Tag.Lyrics)) embeddedLyrics = tfile.Tag.Lyrics;

                                if (tfile.Properties != null && tfile.Properties.Duration > TimeSpan.Zero)
                                    duration = tfile.Properties.Duration.TotalSeconds;

                                if (tfile.Tag.Pictures != null && tfile.Tag.Pictures.Length > 0)
                                {
                                    var pic = tfile.Tag.Pictures[0];
                                    coverArt = OptimizeCoverArt(pic.Data?.Data);
                                }
                                break;
                            }
                            catch (IOException)
                            {
                                System.Threading.Thread.Sleep(50);
                            }
                            catch
                            {
                                break;
                            }
                        }

                        // Check for matching .lrc or .txt file in same folder with same name, or embedded lyrics
                        string lrcFile = Path.ChangeExtension(file, ".lrc");
                        string txtFile = Path.ChangeExtension(file, ".txt");
                        string? autoLyrics = null;

                        if (System.IO.File.Exists(lrcFile))
                        {
                            try { autoLyrics = System.IO.File.ReadAllText(lrcFile); } catch { }
                        }
                        else if (System.IO.File.Exists(txtFile))
                        {
                            try { autoLyrics = System.IO.File.ReadAllText(txtFile); } catch { }
                        }
                        else if (!string.IsNullOrWhiteSpace(embeddedLyrics))
                        {
                            autoLyrics = embeddedLyrics;
                        }

                        DateTime fileTime = fi.CreationTime;
                        if (fileTime.Year < 1980) fileTime = fi.LastWriteTime;
                        long createdAtMs = new DateTimeOffset(fileTime).ToUnixTimeMilliseconds();

                        var newSong = new SongItem
                        {
                            filePath = file,
                            fileWriteTicks = currentTicks,
                            title = title,
                            artist = artist,
                            album = album,
                            year = year,
                            genre = genre,
                            duration = duration,
                            coverArt = coverArt,
                            lyricsData = autoLyrics,
                            fileUrl = streamUrl,
                            createdAt = createdAtMs
                        };

                        songList.Add(newSong);
                        processed++;

                        long nowTicks = DateTime.UtcNow.Ticks;
                        if (onProgress != null && (processed == total || (nowTicks - lastProgressTime) > TimeSpan.FromMilliseconds(100).Ticks))
                        {
                            lastProgressTime = nowTicks;
                            onProgress(processed, total, Path.GetFileName(file));
                        }
                    }
                    catch { }
                }
            }
            catch { }
            return songList;
        }

        private void InitNativeSMTC()
        {
            try
            {
                if (smtcPlayer != null) return;
                smtcPlayer = new MediaPlayer();
                smtcPlayer.CommandManager.IsEnabled = false;
                smtc = smtcPlayer.SystemMediaTransportControls;
                smtc.IsEnabled = true;
                smtc.IsPlayEnabled = true;
                smtc.IsPauseEnabled = true;
                smtc.IsNextEnabled = true;
                smtc.IsPreviousEnabled = true;
                smtc.IsStopEnabled = true;
                smtc.ButtonPressed += Smtc_ButtonPressed;
                smtc.PlaybackPositionChangeRequested += Smtc_PlaybackPositionChangeRequested;
            }
            catch { }
        }

        private void Smtc_ButtonPressed(SystemMediaTransportControls sender, SystemMediaTransportControlsButtonPressedEventArgs args)
        {
            string? cmd = args.Button switch
            {
                SystemMediaTransportControlsButton.Play => "MEDIA_PLAY",
                SystemMediaTransportControlsButton.Pause => "MEDIA_PAUSE",
                SystemMediaTransportControlsButton.Next => "MEDIA_NEXT",
                SystemMediaTransportControlsButton.Previous => "MEDIA_PREV",
                SystemMediaTransportControlsButton.Stop => "MEDIA_STOP",
                _ => null
            };
            if (cmd == null) return;

            try
            {
                if (!this.IsDisposed && this.IsHandleCreated)
                {
                    this.BeginInvoke((MethodInvoker)delegate
                    {
                        try { webView?.CoreWebView2?.PostWebMessageAsString(cmd); } catch { }
                    });
                }
            }
            catch { }
        }

        private void Smtc_PlaybackPositionChangeRequested(SystemMediaTransportControls sender, PlaybackPositionChangeRequestedEventArgs args)
        {
            try
            {
                double secs = args.RequestedPlaybackPosition.TotalSeconds;
                if (!this.IsDisposed && this.IsHandleCreated)
                {
                    this.BeginInvoke((MethodInvoker)delegate
                    {
                        try
                        {
                            webView?.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "SEEK", time = secs }));
                        }
                        catch { }
                    });
                }
            }
            catch { }
        }

        private void UpdateNativeSMTC()
        {
            if (smtc == null) return;
            try
            {
                smtc.PlaybackStatus = currentPlaybackState.isPlaying
                    ? MediaPlaybackStatus.Playing
                    : MediaPlaybackStatus.Paused;

                double dur = currentPlaybackState.duration;
                double pos = currentPlaybackState.currentTime;
                if (dur > 0 && !double.IsNaN(dur) && !double.IsInfinity(dur))
                {
                    double clampedPos = Math.Max(0, Math.Min(dur, (!double.IsNaN(pos) && !double.IsInfinity(pos)) ? pos : 0));
                    var timeline = new SystemMediaTransportControlsTimelineProperties
                    {
                        StartTime = TimeSpan.Zero,
                        MinSeekTime = TimeSpan.Zero,
                        MaxSeekTime = TimeSpan.FromSeconds(dur),
                        EndTime = TimeSpan.FromSeconds(dur),
                        Position = TimeSpan.FromSeconds(clampedPos)
                    };
                    smtc.UpdateTimelineProperties(timeline);
                }

                string trackKey = $"{currentPlaybackState.filePath}|{currentPlaybackState.title}|{currentPlaybackState.artist}";
                if (trackKey == lastSmtcTrackKey) return;
                lastSmtcTrackKey = trackKey;

                string title = currentPlaybackState.title ?? "";
                string artist = currentPlaybackState.artist ?? "";
                string album = currentPlaybackState.album ?? "";
                string filePath = currentPlaybackState.filePath ?? "";

                var updater = smtc.DisplayUpdater;
                updater.ClearAll();
                updater.Type = MediaPlaybackType.Music;
                updater.MusicProperties.Title = title;
                updater.MusicProperties.Artist = artist;
                updater.MusicProperties.AlbumTitle = album;
                updater.Thumbnail = null;
                updater.Update();

                int seq = Interlocked.Increment(ref smtcArtSeq);
                if (!string.IsNullOrEmpty(filePath) && System.IO.File.Exists(filePath))
                {
                    Task.Run(async () =>
                    {
                        try
                        {
                            byte[]? artBytes = null;
                            using (var tfile = TagLib.File.Create(filePath))
                            {
                                var pic = tfile.Tag?.Pictures?.FirstOrDefault();
                                if (pic?.Data?.Data != null && pic.Data.Data.Length > 0)
                                {
                                    artBytes = pic.Data.Data;
                                }
                            }
                            if (artBytes == null || seq != smtcArtSeq) return;

                            var memStream = new InMemoryRandomAccessStream();
                            using (var writer = new DataWriter(memStream.GetOutputStreamAt(0)))
                            {
                                writer.WriteBytes(artBytes);
                                await writer.StoreAsync();
                                await writer.FlushAsync();
                                writer.DetachStream();
                            }
                            memStream.Seek(0);

                            if (!this.IsDisposed && this.IsHandleCreated)
                            {
                                this.BeginInvoke((MethodInvoker)delegate
                                {
                                    try
                                    {
                                        if (seq != smtcArtSeq || smtc == null)
                                        {
                                            memStream.Dispose();
                                            return;
                                        }
                                        var old = lastSmtcArtStream;
                                        lastSmtcArtStream = memStream;
                                        var u = smtc.DisplayUpdater;
                                        u.Thumbnail = RandomAccessStreamReference.CreateFromStream(memStream);
                                        u.Update();
                                        try { old?.Dispose(); } catch { }
                                    }
                                    catch
                                    {
                                        try { memStream.Dispose(); } catch { }
                                    }
                                });
                            }
                            else
                            {
                                memStream.Dispose();
                            }
                        }
                        catch { }
                    });
                }
            }
            catch { }
        }

        /* ======================= Auto-Update Checker & Installer ======================= */

        private static string? NormalizeUpdateUrl(string? raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return null;
            string s = raw.Trim();
            bool hadScheme = s.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                             s.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
            if (!hadScheme) s = "http://" + s;
            if (!Uri.TryCreate(s, UriKind.Absolute, out var uri)) return null;
            var ub = new UriBuilder(uri);
            if (!hadScheme && uri.IsDefaultPort) ub.Port = 1245;
            string path = ub.Path ?? "";
            if (string.IsNullOrEmpty(path) || path == "/")
            {
                ub.Path = "/melosik/update.json";
            }
            else if (!path.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
            {
                ub.Path = path.TrimEnd('/') + "/update.json";
            }
            return ub.Uri.ToString();
        }

        private static int CompareSemVer(string remoteVer, string localVer)
        {
            int[] Parse(string v)
            {
                string clean = (v ?? "").Trim().TrimStart('v', 'V');
                int dash = clean.IndexOf('-');
                if (dash >= 0) clean = clean.Substring(0, dash);
                var parts = clean.Split('.');
                int[] nums = new int[3];
                for (int i = 0; i < 3 && i < parts.Length; i++)
                {
                    int.TryParse(parts[i], out nums[i]);
                }
                return nums;
            }
            var a = Parse(remoteVer);
            var b = Parse(localVer);
            for (int i = 0; i < 3; i++)
            {
                if (a[i] != b[i]) return a[i].CompareTo(b[i]);
            }
            return 0;
        }

        private void PostUpdateMessage(object payload)
        {
            try
            {
                string json = JsonSerializer.Serialize(payload);
                if (this.InvokeRequired)
                {
                    this.BeginInvoke((Action)(() =>
                    {
                        try { webView?.CoreWebView2?.PostWebMessageAsJson(json); } catch { }
                    }));
                }
                else
                {
                    webView?.CoreWebView2?.PostWebMessageAsJson(json);
                }
            }
            catch { }
        }

        private async Task CheckForUpdatesAsync(string? publicUrl, bool manual)
        {
            if (Interlocked.CompareExchange(ref _isCheckingUpdate, 1, 0) != 0) return;
            try
            {
                var candidates = new List<(string url, string sourceLabel, int timeoutMs)>();
                candidates.Add((LocalUpdateEndpoints[0], "192.168.1.14", 2200));
                candidates.Add((LocalUpdateEndpoints[1], "10.8.0.1", 2200));
                string? normPublic = NormalizeUpdateUrl(publicUrl);
                if (!string.IsNullOrEmpty(normPublic))
                {
                    candidates.Add((normPublic, "Public IP", 5000));
                }

                string? jsonBody = null;
                string? matchedUrl = null;
                string? matchedSource = null;

                foreach (var (url, label, timeoutMs) in candidates)
                {
                    try
                    {
                        using var cts = new CancellationTokenSource(timeoutMs);
                        using var client = new HttpClient();
                        client.DefaultRequestHeaders.UserAgent.ParseAdd($"MelosikPro/{APP_VERSION}");
                        using var resp = await client.GetAsync(url, cts.Token);
                        if (resp.IsSuccessStatusCode)
                        {
                            string body = await resp.Content.ReadAsStringAsync(cts.Token);
                            if (!string.IsNullOrWhiteSpace(body) && body.TrimStart().StartsWith("{"))
                            {
                                jsonBody = body;
                                matchedUrl = url;
                                matchedSource = label;
                                break;
                            }
                        }
                    }
                    catch { }
                }

                if (string.IsNullOrEmpty(jsonBody) || string.IsNullOrEmpty(matchedUrl))
                {
                    PostUpdateMessage(new
                    {
                        type = "UPDATE_CHECK_RESULT",
                        status = "unreachable",
                        currentVersion = APP_VERSION,
                        manual = manual
                    });
                    return;
                }

                using var doc = JsonDocument.Parse(jsonBody);
                var root = doc.RootElement;
                string remoteVersion = root.TryGetProperty("version", out var vP) ? (vP.GetString() ?? "") : "";
                string releaseDate = root.TryGetProperty("releaseDate", out var dP) ? (dP.GetString() ?? "") : "";
                string summary = root.TryGetProperty("summary", out var sP) ? (sP.GetString() ?? "") : "";
                string size = root.TryGetProperty("size", out var szP) ? (szP.GetString() ?? "") : "";
                string rawDl = root.TryGetProperty("downloadUrl", out var dlP) ? (dlP.GetString() ?? "") : "";

                var highlights = new List<string>();
                if (root.TryGetProperty("highlights", out var hlP) && hlP.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in hlP.EnumerateArray())
                    {
                        var txt = item.GetString();
                        if (!string.IsNullOrWhiteSpace(txt)) highlights.Add(txt.Trim());
                    }
                }
                else if (root.TryGetProperty("notes", out var nP) && nP.ValueKind == JsonValueKind.String)
                {
                    var txt = nP.GetString();
                    if (!string.IsNullOrWhiteSpace(txt)) highlights.Add(txt.Trim());
                }

                string resolvedDl = rawDl;
                if (!string.IsNullOrWhiteSpace(rawDl) && !rawDl.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !rawDl.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                {
                    if (Uri.TryCreate(new Uri(matchedUrl), rawDl, out var combined))
                        resolvedDl = combined.ToString();
                }

                bool hasUpdate = !string.IsNullOrWhiteSpace(remoteVersion) && CompareSemVer(remoteVersion, APP_VERSION) > 0;
                PostUpdateMessage(new
                {
                    type = "UPDATE_CHECK_RESULT",
                    status = hasUpdate ? "available" : "up_to_date",
                    currentVersion = APP_VERSION,
                    version = remoteVersion,
                    releaseDate = releaseDate,
                    summary = string.IsNullOrWhiteSpace(summary) ? $"Version {remoteVersion} is ready to install." : summary,
                    highlights = highlights,
                    size = size,
                    downloadUrl = resolvedDl,
                    source = matchedSource,
                    manual = manual
                });
            }
            catch
            {
                PostUpdateMessage(new
                {
                    type = "UPDATE_CHECK_RESULT",
                    status = "error",
                    currentVersion = APP_VERSION,
                    manual = manual
                });
            }
            finally
            {
                Interlocked.Exchange(ref _isCheckingUpdate, 0);
            }
        }

        private async Task InstallUpdateAsync(string downloadUrl, string version)
        {
            if (Interlocked.CompareExchange(ref _isInstallingUpdate, 1, 0) != 0) return;
            try
            {
                PostUpdateMessage(new { type = "UPDATE_DOWNLOAD_PROGRESS", percent = 0, status = "Connecting..." });
                string tempDir = Path.Combine(Path.GetTempPath(), "MelosikProUpdate");
                Directory.CreateDirectory(tempDir);

                string ext = ".zip";
                if (Uri.TryCreate(downloadUrl, UriKind.Absolute, out var u))
                {
                    string pathExt = Path.GetExtension(u.AbsolutePath);
                    if (!string.IsNullOrEmpty(pathExt)) ext = pathExt.ToLowerInvariant();
                }
                string pkgPath = Path.Combine(tempDir, $"MelosikPro_Update_{version.Replace(" ", "")}{ext}");
                if (System.IO.File.Exists(pkgPath)) System.IO.File.Delete(pkgPath);

                using (var client = new HttpClient { Timeout = TimeSpan.FromMinutes(10) })
                {
                    client.DefaultRequestHeaders.UserAgent.ParseAdd($"MelosikPro/{APP_VERSION}");
                    using var resp = await client.GetAsync(downloadUrl, HttpCompletionOption.ResponseHeadersRead);
                    resp.EnsureSuccessStatusCode();
                    long totalBytes = resp.Content.Headers.ContentLength ?? -1;
                    using var input = await resp.Content.ReadAsStreamAsync();
                    using var output = new FileStream(pkgPath, FileMode.Create, FileAccess.Write, FileShare.None, 81920, true);
                    byte[] buffer = new byte[81920];
                    long downloaded = 0;
                    int lastPercent = -1;
                    int bytesRead;
                    while ((bytesRead = await input.ReadAsync(buffer, 0, buffer.Length)) > 0)
                    {
                        await output.WriteAsync(buffer, 0, bytesRead);
                        downloaded += bytesRead;
                        int pct = totalBytes > 0 ? (int)Math.Min(100, (downloaded * 100L) / totalBytes) : 50;
                        if (pct != lastPercent)
                        {
                            lastPercent = pct;
                            PostUpdateMessage(new { type = "UPDATE_DOWNLOAD_PROGRESS", percent = pct, status = $"Downloading {pct}%..." });
                        }
                    }
                }

                PostUpdateMessage(new { type = "UPDATE_DOWNLOAD_PROGRESS", percent = 100, status = "Installing update..." });

                if (ext == ".exe" || ext == ".msi")
                {
                    Process.Start(new ProcessStartInfo { FileName = pkgPath, UseShellExecute = true });
                    this.BeginInvoke((Action)(() => Application.Exit()));
                }
                else if (ext == ".zip")
                {
                    string extractDir = Path.Combine(tempDir, "extracted");
                    if (Directory.Exists(extractDir)) Directory.Delete(extractDir, true);
                    ZipFile.ExtractToDirectory(pkgPath, extractDir, true);

                    string appDir = AppContext.BaseDirectory.TrimEnd('\\');
                    string exePath = Application.ExecutablePath;
                    int pid = Process.GetCurrentProcess().Id;
                    string scriptPath = Path.Combine(tempDir, "apply_update.cmd");
                    string cmd = $@"@echo off
:wait
tasklist /FI ""PID eq {pid}"" | find ""{pid}"" >nul
if not errorlevel 1 (
    timeout /t 1 /nobreak >nul
    goto wait
)
xcopy /E /Y /I ""{extractDir}\*"" ""{appDir}\"" >nul
start """" ""{exePath}""
del ""%~f0""
";
                    System.IO.File.WriteAllText(scriptPath, cmd, Encoding.Default);
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = "cmd.exe",
                        Arguments = $"/c \"\"{scriptPath}\"\"",
                        CreateNoWindow = true,
                        UseShellExecute = false
                    });
                    this.BeginInvoke((Action)(() => Application.Exit()));
                }
                else
                {
                    Process.Start(new ProcessStartInfo { FileName = pkgPath, UseShellExecute = true });
                }
            }
            catch (Exception ex)
            {
                PostUpdateMessage(new { type = "UPDATE_DOWNLOAD_ERROR", message = ex.Message });
            }
            finally
            {
                Interlocked.Exchange(ref _isInstallingUpdate, 0);
            }
        }

        /* ======================= Track Downloader (YouTube & Spotify) ======================= */
        private int _isDownloadingTrack = 0;

        private static string? FindToolExecutable(string exeName)
        {
            string fileName = exeName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? exeName : exeName + ".exe";
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    string candidate = Path.Combine(dir.Trim(), fileName);
                    if (System.IO.File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var extraDirs = new List<string>
            {
                AppDomain.CurrentDomain.BaseDirectory,
                Path.Combine(localApp, "Programs", "Python", "Python314", "Scripts"),
                Path.Combine(localApp, "Programs", "Python", "Python313", "Scripts"),
                Path.Combine(localApp, "Programs", "Python", "Python312", "Scripts"),
                Path.Combine(localApp, "Programs", "Python", "Python311", "Scripts"),
                Path.Combine(localApp, "Microsoft", "WinGet", "Links")
            };

            foreach (string dir in extraDirs)
            {
                try
                {
                    string candidate = Path.Combine(dir, fileName);
                    if (System.IO.File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            // Check WinGet packages folder for ffmpeg if needed
            if (exeName.Equals("ffmpeg", StringComparison.OrdinalIgnoreCase))
            {
                try
                {
                    string wingetPkgs = Path.Combine(localApp, "Microsoft", "WinGet", "Packages");
                    if (Directory.Exists(wingetPkgs))
                    {
                        var found = Directory.GetFiles(wingetPkgs, "ffmpeg.exe", SearchOption.AllDirectories).FirstOrDefault();
                        if (!string.IsNullOrEmpty(found)) return found;
                    }
                }
                catch { }
            }

            return null;
        }

        private static async Task<(string query, string displayTitle)?> ResolveSpotifyTrackInfoAsync(string spotifyUrl)
        {
            try
            {
                using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(12) };
                http.DefaultRequestHeaders.UserAgent.ParseAdd("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36");

                // 1) Fetch Spotify page HTML to extract both title and artist cleanly from <title> / og:description
                string html = await http.GetStringAsync(spotifyUrl);
                string ogTitle = "";
                string ogDesc = "";

                var mTitle = Regex.Match(html, "<meta\\s+property=\"og:title\"\\s+content=\"([^\"]+)\"", RegexOptions.IgnoreCase);
                if (mTitle.Success) ogTitle = WebUtility.HtmlDecode(mTitle.Groups[1].Value).Trim();

                var mDesc = Regex.Match(html, "<meta\\s+property=\"og:description\"\\s+content=\"([^\"]+)\"", RegexOptions.IgnoreCase);
                if (mDesc.Success) ogDesc = WebUtility.HtmlDecode(mDesc.Groups[1].Value).Trim();

                string artist = "";
                if (!string.IsNullOrWhiteSpace(ogDesc))
                {
                    // Format is usually: "Artist · Song · 2022" or "Listen to X on Spotify. Artist · Song · 2022."
                    string cleanDesc = ogDesc;
                    int dotIdx = cleanDesc.IndexOf("Spotify.", StringComparison.OrdinalIgnoreCase);
                    if (dotIdx >= 0) cleanDesc = cleanDesc.Substring(dotIdx + 8).Trim();
                    string[] parts = cleanDesc.Split('·');
                    if (parts.Length >= 1) artist = parts[0].Trim();
                }

                if (string.IsNullOrWhiteSpace(ogTitle))
                {
                    // Fallback to public oEmbed endpoint
                    string oembedJson = await http.GetStringAsync($"https://open.spotify.com/oembed?url={Uri.EscapeDataString(spotifyUrl)}");
                    using var doc = JsonDocument.Parse(oembedJson);
                    if (doc.RootElement.TryGetProperty("title", out var tProp))
                    {
                        ogTitle = (tProp.GetString() ?? "").Trim();
                    }
                }

                if (!string.IsNullOrWhiteSpace(ogTitle))
                {
                    string display = !string.IsNullOrWhiteSpace(artist) ? $"{artist} - {ogTitle}" : ogTitle;
                    string query = !string.IsNullOrWhiteSpace(artist) ? $"{artist} - {ogTitle} audio" : $"{ogTitle} audio";
                    return (query, display);
                }
            }
            catch { }
            return null;
        }

        private async Task DownloadTrackAsync(string url, string source, string format, string folderPath)
        {
            if (Interlocked.CompareExchange(ref _isDownloadingTrack, 1, 0) != 0)
            {
                PostUpdateMessage(new { type = "DOWNLOAD_ERROR", message = "Another download is already in progress." });
                return;
            }

            try
            {
                url = (url ?? "").Trim();
                format = (format ?? "mp3").Trim().ToLowerInvariant();
                if (format != "mp3" && format != "m4a" && format != "flac") format = "mp3";

                if (string.IsNullOrWhiteSpace(url) || (!url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
                {
                    PostUpdateMessage(new { type = "DOWNLOAD_ERROR", message = "Please enter a valid YouTube or Spotify URL." });
                    return;
                }

                if (string.IsNullOrWhiteSpace(folderPath) || !Directory.Exists(folderPath))
                {
                    PostUpdateMessage(new { type = "DOWNLOAD_ERROR", message = "Please choose a valid music folder first." });
                    return;
                }

                string? ytdlp = FindToolExecutable("yt-dlp");
                string? ffmpeg = FindToolExecutable("ffmpeg");
                string? spotdl = FindToolExecutable("spotdl");

                if (string.IsNullOrEmpty(ytdlp) && !(source == "spotify" && !string.IsNullOrEmpty(spotdl)))
                {
                    PostUpdateMessage(new { type = "DOWNLOAD_ERROR", message = "yt-dlp was not found on this PC. Install it with: pip install yt-dlp" });
                    return;
                }

                var audioExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus" };
                var beforeFiles = new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);
                foreach (string f in Directory.GetFiles(folderPath))
                {
                    if (audioExts.Contains(Path.GetExtension(f)))
                    {
                        beforeFiles[f] = System.IO.File.GetLastWriteTimeUtc(f);
                    }
                }

                string targetArg = url;
                string displayLabel = "";
                bool useSpotdlDirect = false;

                if (source == "spotify")
                {
                    PostUpdateMessage(new { type = "DOWNLOAD_PROGRESS", percent = 8, message = "Reading Spotify track metadata..." });
                    var info = await ResolveSpotifyTrackInfoAsync(url);
                    if (info.HasValue && !string.IsNullOrEmpty(ytdlp))
                    {
                        displayLabel = info.Value.displayTitle;
                        targetArg = $"ytsearch1:{info.Value.query}";
                        PostUpdateMessage(new { type = "DOWNLOAD_PROGRESS", percent = 15, message = $"Downloading: {displayLabel}" });
                    }
                    else if (!string.IsNullOrEmpty(spotdl))
                    {
                        useSpotdlDirect = true;
                        PostUpdateMessage(new { type = "DOWNLOAD_PROGRESS", percent = 15, message = "Downloading via spotDL..." });
                    }
                    else
                    {
                        PostUpdateMessage(new { type = "DOWNLOAD_ERROR", message = "Could not resolve this Spotify link. Make sure it is a public Spotify track URL." });
                        return;
                    }
                }
                else
                {
                    PostUpdateMessage(new { type = "DOWNLOAD_PROGRESS", percent = 10, message = "Fetching YouTube audio..." });
                }

                string exePath;
                var argsList = new List<string>();

                if (useSpotdlDirect && !string.IsNullOrEmpty(spotdl))
                {
                    exePath = spotdl;
                    argsList.Add("download");
                    argsList.Add(url);
                    argsList.Add("--output");
                    argsList.Add(folderPath);
                    argsList.Add("--format");
                    argsList.Add(format);
                }
                else
                {
                    exePath = ytdlp!;
                    argsList.Add("-x");
                    argsList.Add("--audio-format");
                    argsList.Add(format);
                    argsList.Add("--audio-quality");
                    argsList.Add("0");
                    argsList.Add("--no-playlist");
                    argsList.Add("--newline");
                    argsList.Add("--progress");
                    if (!string.IsNullOrEmpty(ffmpeg))
                    {
                        argsList.Add("--ffmpeg-location");
                        argsList.Add(Path.GetDirectoryName(ffmpeg)!);
                        argsList.Add("--embed-thumbnail");
                        argsList.Add("--add-metadata");
                    }
                    argsList.Add("-o");
                    argsList.Add(Path.Combine(folderPath, "%(title)s.%(ext)s"));
                    argsList.Add(targetArg);
                }

                var psi = new ProcessStartInfo
                {
                    FileName = exePath,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                foreach (string a in argsList) psi.ArgumentList.Add(a);

                var lastErrLines = new Queue<string>();
                var pctRegex = new Regex(@"(\d{1,3}(?:\.\d+)?)%", RegexOptions.Compiled);

                using (var proc = new Process { StartInfo = psi })
                {
                    proc.OutputDataReceived += (s, ev) =>
                    {
                        if (string.IsNullOrWhiteSpace(ev.Data)) return;
                        string line = ev.Data.Trim();
                        var m = pctRegex.Match(line);
                        if (m.Success && double.TryParse(m.Groups[1].Value, System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out double rawPct))
                        {
                            double mapped = 15.0 + (Math.Max(0, Math.Min(100, rawPct)) * 0.75);
                            string msg = string.IsNullOrEmpty(displayLabel)
                                ? $"Downloading audio... {rawPct:0.0}%"
                                : $"Downloading {displayLabel}... {rawPct:0.0}%";
                            PostUpdateMessage(new { type = "DOWNLOAD_PROGRESS", percent = mapped, message = msg });
                        }
                        else if (line.Contains("[ExtractAudio]", StringComparison.OrdinalIgnoreCase) || line.Contains("[EmbedThumbnail]", StringComparison.OrdinalIgnoreCase))
                        {
                            PostUpdateMessage(new { type = "DOWNLOAD_PROGRESS", percent = 94, message = $"Converting to {format.ToUpperInvariant()} & embedding cover..." });
                        }
                    };

                    proc.ErrorDataReceived += (s, ev) =>
                    {
                        if (string.IsNullOrWhiteSpace(ev.Data)) return;
                        lock (lastErrLines)
                        {
                            lastErrLines.Enqueue(ev.Data.Trim());
                            if (lastErrLines.Count > 5) lastErrLines.Dequeue();
                        }
                    };

                    proc.Start();
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    await proc.WaitForExitAsync();

                    if (proc.ExitCode != 0)
                    {
                        string errDetail;
                        lock (lastErrLines) { errDetail = string.Join(" ", lastErrLines); }
                        if (errDetail.Length > 180) errDetail = errDetail.Substring(0, 180) + "...";
                        PostUpdateMessage(new
                        {
                            type = "DOWNLOAD_ERROR",
                            message = string.IsNullOrWhiteSpace(errDetail)
                                ? "Download failed. Please verify the URL and try again."
                                : $"Download failed: {errDetail}"
                        });
                        return;
                    }
                }

                // Detect the newly written audio file in the user's music folder
                string? savedFile = null;
                DateTime newestTime = DateTime.MinValue;
                foreach (string f in Directory.GetFiles(folderPath))
                {
                    if (!audioExts.Contains(Path.GetExtension(f))) continue;
                    DateTime wt = System.IO.File.GetLastWriteTimeUtc(f);
                    if (!beforeFiles.TryGetValue(f, out DateTime prevWt) || wt > prevWt)
                    {
                        if (wt > newestTime)
                        {
                            newestTime = wt;
                            savedFile = f;
                        }
                    }
                }

                string fileName = !string.IsNullOrEmpty(savedFile) ? Path.GetFileName(savedFile) : "";
                string finalTitle = !string.IsNullOrWhiteSpace(displayLabel)
                    ? displayLabel
                    : (!string.IsNullOrEmpty(savedFile) ? Path.GetFileNameWithoutExtension(savedFile) : "Downloaded Track");

                PostUpdateMessage(new { type = "DOWNLOAD_PROGRESS", percent = 98, message = "Updating your music library..." });
                RescanAndSendFolderSongs(folderPath);

                PostUpdateMessage(new
                {
                    type = "DOWNLOAD_COMPLETE",
                    title = finalTitle,
                    fileName = fileName,
                    filePath = savedFile ?? "",
                    source = source
                });
            }
            catch (Exception ex)
            {
                PostUpdateMessage(new { type = "DOWNLOAD_ERROR", message = $"Download error: {ex.Message}" });
            }
            finally
            {
                Interlocked.Exchange(ref _isDownloadingTrack, 0);
            }
        }

        /* ======================= Secret Share Server Importer ======================= */
        private int _isImportingShare = 0;
        private CancellationTokenSource? _importCts = null;

        private async Task ImportFromShareServerAsync(string baseUrl, string folderPath, bool skipExisting)
        {
            if (Interlocked.CompareExchange(ref _isImportingShare, 1, 0) != 0)
            {
                PostUpdateMessage(new { type = "IMPORT_ERROR", message = "An import is already in progress." });
                return;
            }

            _importCts?.Dispose();
            _importCts = new CancellationTokenSource();
            var ct = _importCts.Token;

            try
            {
                baseUrl = (baseUrl ?? "").Trim().TrimEnd('/');
                if (!baseUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !baseUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                {
                    PostUpdateMessage(new { type = "IMPORT_ERROR", message = "Please enter a valid http:// or https:// server URL." });
                    return;
                }
                if (string.IsNullOrWhiteSpace(folderPath) || !Directory.Exists(folderPath))
                {
                    PostUpdateMessage(new { type = "IMPORT_ERROR", message = "Please choose a valid music folder first." });
                    return;
                }

                using var http = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };
                PostUpdateMessage(new { type = "IMPORT_PROGRESS", percent = 3, message = "Fetching song & lyrics list from server..." });

                string manifestJson = await http.GetStringAsync($"{baseUrl}/api/manifest", ct);
                using var doc = JsonDocument.Parse(manifestJson);
                if (!doc.RootElement.TryGetProperty("files", out var filesElem) || filesElem.ValueKind != JsonValueKind.Array)
                {
                    PostUpdateMessage(new { type = "IMPORT_ERROR", message = "Invalid server response — make sure melosik_share_server.py is running." });
                    return;
                }

                var allowedExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
                {
                    ".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus", ".lrc", ".txt"
                };

                var fileEntries = new List<(string name, long size)>();
                foreach (var item in filesElem.EnumerateArray())
                {
                    string name = item.TryGetProperty("name", out var nProp) ? (nProp.GetString() ?? "") : "";
                    long size = item.TryGetProperty("size", out var sProp) && sProp.ValueKind == JsonValueKind.Number ? sProp.GetInt64() : -1;
                    string safeName = Path.GetFileName(name);
                    if (string.IsNullOrWhiteSpace(safeName) || safeName != name) continue;
                    if (!allowedExts.Contains(Path.GetExtension(safeName))) continue;
                    fileEntries.Add((safeName, size));
                }

                if (fileEntries.Count == 0)
                {
                    PostUpdateMessage(new { type = "IMPORT_COMPLETE", downloaded = 0, skipped = 0, cancelled = false });
                    return;
                }

                int total = fileEntries.Count;
                int downloaded = 0;
                int skipped = 0;
                bool cancelled = false;

                for (int i = 0; i < total; i++)
                {
                    if (ct.IsCancellationRequested)
                    {
                        cancelled = true;
                        break;
                    }

                    var (name, remoteSize) = fileEntries[i];
                    string destPath = Path.Combine(folderPath, name);

                    if (skipExisting && System.IO.File.Exists(destPath))
                    {
                        long localSize = new FileInfo(destPath).Length;
                        if (remoteSize < 0 || localSize == remoteSize)
                        {
                            skipped++;
                            double pctSkip = 5.0 + ((i + 1) * 92.0 / total);
                            if ((i + 1) % 5 == 0 || i == total - 1)
                            {
                                PostUpdateMessage(new
                                {
                                    type = "IMPORT_PROGRESS",
                                    percent = pctSkip,
                                    message = $"Checking {i + 1}/{total} ({downloaded} downloaded, {skipped} skipped)..."
                                });
                            }
                            continue;
                        }
                    }

                    double pctNow = 5.0 + (i * 92.0 / total);
                    PostUpdateMessage(new
                    {
                        type = "IMPORT_PROGRESS",
                        percent = pctNow,
                        message = $"Importing {i + 1}/{total}: {name}"
                    });

                    string fileUrl = $"{baseUrl}/api/file?name={Uri.EscapeDataString(name)}";
                    string tmpPath = destPath + ".melosik_tmp";
                    try
                    {
                        _suppressWatcherUntil = DateTime.UtcNow.AddSeconds(6);
                        using var resp = await http.GetAsync(fileUrl, HttpCompletionOption.ResponseHeadersRead, ct);
                        resp.EnsureSuccessStatusCode();
                        await using (var netStream = await resp.Content.ReadAsStreamAsync(ct))
                        await using (var fs = new FileStream(tmpPath, FileMode.Create, FileAccess.Write, FileShare.None, 65536, true))
                        {
                            await netStream.CopyToAsync(fs, 65536, ct);
                        }
                        if (System.IO.File.Exists(destPath)) System.IO.File.Delete(destPath);
                        System.IO.File.Move(tmpPath, destPath);
                        downloaded++;
                    }
                    catch (OperationCanceledException)
                    {
                        try { if (System.IO.File.Exists(tmpPath)) System.IO.File.Delete(tmpPath); } catch { }
                        cancelled = true;
                        break;
                    }
                    catch
                    {
                        try { if (System.IO.File.Exists(tmpPath)) System.IO.File.Delete(tmpPath); } catch { }
                    }
                }

                if (downloaded > 0)
                {
                    PostUpdateMessage(new { type = "IMPORT_PROGRESS", percent = 98, message = "Refreshing your music library..." });
                    RescanAndSendFolderSongs(folderPath);
                }

                PostUpdateMessage(new
                {
                    type = "IMPORT_COMPLETE",
                    downloaded = downloaded,
                    skipped = skipped,
                    cancelled = cancelled
                });
            }
            catch (OperationCanceledException)
            {
                PostUpdateMessage(new { type = "IMPORT_COMPLETE", downloaded = 0, skipped = 0, cancelled = true });
            }
            catch (Exception ex)
            {
                PostUpdateMessage(new { type = "IMPORT_ERROR", message = $"Import failed: {ex.Message}" });
            }
            finally
            {
                Interlocked.Exchange(ref _isImportingShare, 0);
            }
        }
    }

    public class BoundedStream : Stream
    {
        private readonly Stream _baseStream;
        private long _remaining;

        public BoundedStream(Stream baseStream, long length)
        {
            _baseStream = baseStream ?? throw new ArgumentNullException(nameof(baseStream));
            _remaining = Math.Max(0, length);
        }

        public override bool CanRead => _baseStream.CanRead;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => _remaining;
        public override long Position
        {
            get => _baseStream.Position;
            set => throw new NotSupportedException();
        }

        public override void Flush() => _baseStream.Flush();

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (_remaining <= 0) return 0;
            int toRead = (int)Math.Min(count, _remaining);
            int read = _baseStream.Read(buffer, offset, toRead);
            if (read <= 0) return 0;
            _remaining -= read;
            return read;
        }

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _baseStream.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
