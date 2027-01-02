using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Dwell")]
[assembly: AssemblyDescription("Dwell · QQ 群聊中枢启动器")]
[assembly: AssemblyConfiguration("")]
[assembly: AssemblyCompany("Dwell")]
[assembly: AssemblyProduct("Dwell")]
[assembly: AssemblyCopyright("Dwell")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace DwellLauncher
{
    internal static class NativeMethods
    {
        public const int SW_RESTORE = 9;
        public const int SW_SHOW = 5;
        public const int CS_DROPSHADOW = 0x00020000;
        public const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        public const int DWMWCP_ROUND = 2;
        public const uint SHCNE_ASSOCCHANGED = 0x08000000;
        public const uint SHCNF_IDLIST = 0x0000;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        public static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

        [DllImport("shell32.dll")]
        public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll")]
        public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("kernel32.dll")]
        public static extern bool AttachConsole(int dwProcessId);

        public static void EnableDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
                SetProcessDpiAwarenessContext(new IntPtr(-4));
                return;
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }
    }

    internal sealed class HubEndpoint
    {
        public string Host;
        public int Port;
        public string UiUrl;
    }

    internal sealed class NodeCheckResult
    {
        public bool Ok;
        public string ExecutablePath;
        public string VersionString;
        public string ErrorMessage;
    }

    internal sealed class ShortcutTargetInfo
    {
        public string Path;
        public bool Exists;
        public bool Valid;
    }

    internal static class DwellHelpers
    {
        public static readonly Version MinNodeVersion = new Version(22, 13, 0);
        public static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

        public static string GetExePath()
        {
            return Assembly.GetExecutingAssembly().Location;
        }

        public static string ResolveRootDir(string overrideRoot)
        {
            if (!string.IsNullOrEmpty(overrideRoot))
            {
                string full = Path.GetFullPath(overrideRoot);
                if (File.Exists(Path.Combine(full, "hub.mjs"))) return full;
            }

            string exeDir = Path.GetDirectoryName(GetExePath()) ?? Environment.CurrentDirectory;
            if (File.Exists(Path.Combine(exeDir, "hub.mjs"))) return exeDir;

            DirectoryInfo parent = Directory.GetParent(exeDir);
            if (parent != null && File.Exists(Path.Combine(parent.FullName, "hub.mjs")))
            {
                return parent.FullName;
            }

            return exeDir;
        }

        public static Icon LoadAppIcon(Size desiredSize)
        {
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream("dwell.ico"))
                {
                    if (s != null)
                    {
                        using (MemoryStream ms = new MemoryStream())
                        {
                            s.CopyTo(ms);
                            ms.Position = 0;
                            return new Icon(ms, desiredSize);
                        }
                    }
                }
            }
            catch { }

            try
            {
                string root = ResolveRootDir(null);
                string icoFile = Path.Combine(root, "src", "dwell.ico");
                if (File.Exists(icoFile))
                {
                    return new Icon(icoFile, desiredSize);
                }
            }
            catch { }

            try
            {
                Icon assoc = Icon.ExtractAssociatedIcon(GetExePath());
                if (assoc != null) return assoc;
            }
            catch { }

            return SystemIcons.Application;
        }

        public static bool IsWindowsLightTheme()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    if (key != null)
                    {
                        object v = key.GetValue("AppsUseLightTheme");
                        if (v != null) return Convert.ToInt32(v) != 0;
                    }
                }
            }
            catch { }
            return true;
        }

        public static Image LoadSplashLogoImage(bool darkMode)
        {
            string resName = darkMode ? "splash-logo-night.png" : "splash-logo-day.png";
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream(resName) ?? asm.GetManifestResourceStream("splash-logo-day.png"))
                {
                    if (s != null)
                    {
                        using (MemoryStream ms = new MemoryStream())
                        {
                            s.CopyTo(ms);
                            ms.Position = 0;
                            using (Image tmp = Image.FromStream(ms))
                            {
                                return new Bitmap(tmp);
                            }
                        }
                    }
                }
            }
            catch { }

            try
            {
                string root = ResolveRootDir(null);
                string pngPath = Path.Combine(root, "src", "web", darkMode ? "icon-192-dark.png" : "icon-192.png");
                if (File.Exists(pngPath))
                {
                    using (Image tmp = Image.FromFile(pngPath))
                    {
                        return new Bitmap(tmp);
                    }
                }
            }
            catch { }

            using (Icon ic = LoadAppIcon(new Size(64, 64)))
            {
                return ic.ToBitmap();
            }
        }

        public static HubEndpoint ReadHubEndpoint(string rootDir)
        {
            string host = "127.0.0.1";
            int port = 18765;

            string[] candidates = new string[]
            {
                Environment.GetEnvironmentVariable("HUB_CONFIG"),
                Path.Combine(rootDir, "config.json"),
                Path.Combine(rootDir, "config.example.json")
            };

            foreach (string path in candidates)
            {
                if (string.IsNullOrEmpty(path) || !File.Exists(path)) continue;
                try
                {
                    string raw = File.ReadAllText(path, Encoding.UTF8);
                    Dictionary<string, object> root = Json.DeserializeObject(raw) as Dictionary<string, object>;
                    if (root != null && root.ContainsKey("server"))
                    {
                        Dictionary<string, object> srv = root["server"] as Dictionary<string, object>;
                        if (srv != null)
                        {
                            if (srv.ContainsKey("host") && srv["host"] != null)
                            {
                                string h = srv["host"].ToString().Trim();
                                if (!string.IsNullOrEmpty(h)) host = h;
                            }
                            if (srv.ContainsKey("port") && srv["port"] != null)
                            {
                                int parsed;
                                if (int.TryParse(srv["port"].ToString(), out parsed) && parsed >= 1 && parsed <= 65535)
                                {
                                    port = parsed;
                                }
                            }
                        }
                    }
                    break;
                }
                catch { }
            }

            string connectHost = (host == "0.0.0.0" || host == "::" || host == "[::]") ? "127.0.0.1" : host;
            return new HubEndpoint
            {
                Host = connectHost,
                Port = port,
                UiUrl = "http://" + connectHost + ":" + port
            };
        }

        public static HttpWebRequest CreateLoopbackRequest(string url, string method, int timeoutMs)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = method;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Proxy = null; // Bypass system proxy/Clash for local loopback
            req.KeepAlive = false;
            return req;
        }

        public static bool IsHubRunning(string uiUrl, int timeoutMs)
        {
            try
            {
                HttpWebRequest req = CreateLoopbackRequest(uiUrl.TrimEnd('/') + "/api/state", "GET", timeoutMs);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    if ((int)resp.StatusCode != 200) return false;
                    using (Stream stream = resp.GetResponseStream())
                    {
                        if (stream == null) return false;
                        using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                        {
                            char[] buf = new char[512];
                            int n = reader.Read(buf, 0, buf.Length);
                            string head = new string(buf, 0, n);
                            return head.Contains("\"routing\"") || head.Contains("\"qq\"") || head.Contains("\"agents\"");
                        }
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        public static NodeCheckResult FindValidNode()
        {
            List<string> candidates = new List<string>();
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            Action<string> addCandidate = delegate(string p)
            {
                if (string.IsNullOrEmpty(p)) return;
                try
                {
                    string full = Path.GetFullPath(p);
                    if (File.Exists(full) && seen.Add(full)) candidates.Add(full);
                }
                catch { }
            };

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string trimmed = dir.Trim().Trim('"');
                if (!string.IsNullOrEmpty(trimmed))
                {
                    addCandidate(Path.Combine(trimmed, "node.exe"));
                }
            }

            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string nvmSym = Environment.GetEnvironmentVariable("NVM_SYMLINK");

            addCandidate(Path.Combine(pf, "nodejs", "node.exe"));
            addCandidate(Path.Combine(pf86, "nodejs", "node.exe"));
            addCandidate(Path.Combine(local, "Programs", "nodejs", "node.exe"));
            if (!string.IsNullOrEmpty(nvmSym)) addCandidate(Path.Combine(nvmSym, "node.exe"));
            addCandidate(Path.Combine(local, "Volta", "bin", "node.exe"));

            string bestOldPath = null;
            string bestOldVer = null;

            foreach (string exe in candidates)
            {
                string verText;
                Version parsed;
                if (TryGetNodeVersion(exe, out verText, out parsed))
                {
                    if (parsed >= MinNodeVersion)
                    {
                        return new NodeCheckResult
                        {
                            Ok = true,
                            ExecutablePath = exe,
                            VersionString = verText
                        };
                    }
                    if (bestOldPath == null)
                    {
                        bestOldPath = exe;
                        bestOldVer = verText;
                    }
                }
            }

            if (bestOldPath != null)
            {
                return new NodeCheckResult
                {
                    Ok = false,
                    ExecutablePath = bestOldPath,
                    VersionString = bestOldVer,
                    ErrorMessage = "当前 Node.js 版本过低（检测到 " + bestOldVer + "），Dwell 需要 Node.js " + MinNodeVersion.ToString(3) + " 或更高版本。"
                };
            }

            return new NodeCheckResult
            {
                Ok = false,
                ErrorMessage = "未在本机检测到 Node.js，Dwell 需要 Node.js " + MinNodeVersion.ToString(3) + " 或更高版本。"
            };
        }

        private static bool TryGetNodeVersion(string exePath, out string rawVersion, out Version parsedVersion)
        {
            rawVersion = null;
            parsedVersion = null;
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(exePath, "-v");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process p = Process.Start(psi))
                {
                    if (p == null) return false;
                    string output = p.StandardOutput.ReadToEnd().Trim();
                    if (!p.WaitForExit(3500))
                    {
                        try { p.Kill(); } catch { }
                        return false;
                    }
                    Match m = Regex.Match(output, @"v?(\d+)\.(\d+)\.(\d+)");
                    if (!m.Success) return false;
                    rawVersion = "v" + m.Groups[1].Value + "." + m.Groups[2].Value + "." + m.Groups[3].Value;
                    parsedVersion = new Version(
                        int.Parse(m.Groups[1].Value),
                        int.Parse(m.Groups[2].Value),
                        int.Parse(m.Groups[3].Value));
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        public static string FindPreferredChromiumExe()
        {
            string defaultProgId = "";
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice"))
                {
                    if (key != null)
                    {
                        object v = key.GetValue("ProgId");
                        if (v != null) defaultProgId = v.ToString();
                    }
                }
            }
            catch { }

            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

            string[] edgePaths = new string[]
            {
                Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(local, "Microsoft", "Edge", "Application", "msedge.exe")
            };

            string[] chromePaths = new string[]
            {
                Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(pf86, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe")
            };

            string[] bravePaths = new string[]
            {
                Path.Combine(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
                Path.Combine(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
            };

            List<string[]> order = new List<string[]>();
            if (defaultProgId.IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                order.Add(chromePaths);
                order.Add(edgePaths);
                order.Add(bravePaths);
            }
            else if (defaultProgId.IndexOf("Brave", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                order.Add(bravePaths);
                order.Add(edgePaths);
                order.Add(chromePaths);
            }
            else
            {
                // Default to Edge first when Edge is default or neutral (built into Windows 10/11)
                order.Add(edgePaths);
                order.Add(chromePaths);
                order.Add(bravePaths);
            }

            foreach (string[] group in order)
            {
                foreach (string p in group)
                {
                    if (!string.IsNullOrEmpty(p) && File.Exists(p)) return p;
                }
            }
            return null;
        }

        public static bool TryFocusExistingDwellWindow(IntPtr excludeHandle)
        {
            IntPtr found = IntPtr.Zero;
            uint myPid = (uint)Process.GetCurrentProcess().Id;

            NativeMethods.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (hWnd == excludeHandle || !NativeMethods.IsWindowVisible(hWnd)) return true;
                uint pid;
                NativeMethods.GetWindowThreadProcessId(hWnd, out pid);
                if (pid == myPid) return true;

                int len = NativeMethods.GetWindowTextLength(hWnd);
                if (len <= 0 || len > 256) return true;
                StringBuilder sb = new StringBuilder(len + 1);
                NativeMethods.GetWindowText(hWnd, sb, sb.Capacity);
                string title = sb.ToString().Trim();

                if (title.StartsWith("Dwell ·", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(title, "Dwell", StringComparison.OrdinalIgnoreCase))
                {
                    found = hWnd;
                    return false;
                }
                return true;
            }, IntPtr.Zero);

            if (found == IntPtr.Zero) return false;

            try
            {
                if (NativeMethods.IsIconic(found))
                {
                    NativeMethods.ShowWindow(found, NativeMethods.SW_RESTORE);
                }
                else
                {
                    NativeMethods.ShowWindow(found, NativeMethods.SW_SHOW);
                }

                IntPtr fg = NativeMethods.GetForegroundWindow();
                uint fgPid;
                uint fgThread = fg != IntPtr.Zero ? NativeMethods.GetWindowThreadProcessId(fg, out fgPid) : 0;
                uint curThread = NativeMethods.GetCurrentThreadId();
                bool attached = false;
                try
                {
                    if (fgThread != 0 && fgThread != curThread)
                    {
                        attached = NativeMethods.AttachThreadInput(curThread, fgThread, true);
                    }
                    NativeMethods.BringWindowToTop(found);
                    NativeMethods.SetForegroundWindow(found);
                }
                finally
                {
                    if (attached) NativeMethods.AttachThreadInput(curThread, fgThread, false);
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        public static void OpenDwellConsole(string uiUrl, bool preferAppWindow)
        {
            if (preferAppWindow)
            {
                string chromium = FindPreferredChromiumExe();
                if (!string.IsNullOrEmpty(chromium))
                {
                    try
                    {
                        ProcessStartInfo psi = new ProcessStartInfo(chromium, "--app=" + uiUrl);
                        psi.UseShellExecute = false;
                        Process.Start(psi);
                        return;
                    }
                    catch { }
                }
            }

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(uiUrl);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch { }
        }

        public static string ReadRecentLogSnippet(string rootDir)
        {
            try
            {
                string logDir = Path.Combine(rootDir, "logs");
                if (!Directory.Exists(logDir)) return null;
                DirectoryInfo di = new DirectoryInfo(logDir);
                FileInfo[] files = di.GetFiles("*.log");
                if (files.Length == 0) return null;
                Array.Sort(files, delegate(FileInfo a, FileInfo b) { return b.LastWriteTimeUtc.CompareTo(a.LastWriteTimeUtc); });
                string[] lines = File.ReadAllLines(files[0].FullName, Encoding.UTF8);
                int start = Math.Max(0, lines.Length - 6);
                StringBuilder sb = new StringBuilder();
                for (int i = start; i < lines.Length; i++)
                {
                    if (!string.IsNullOrWhiteSpace(lines[i])) sb.AppendLine(lines[i]);
                }
                string text = sb.ToString().Trim();
                return text.Length > 0 ? text : null;
            }
            catch
            {
                return null;
            }
        }

        public static string GetBootMutexName(string rootDir)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(rootDir.ToLowerInvariant()));
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < 8; i++) sb.Append(bytes[i].ToString("x2"));
                return "Local\\Dwell.Launcher.Boot." + sb.ToString();
            }
        }

        public static void RequestHubShutdown(string uiUrl, bool force, out int statusCode, out string errorMessage)
        {
            statusCode = 0;
            errorMessage = null;
            string origin = new Uri(uiUrl).GetLeftPart(UriPartial.Authority);

            long ownerQq = 0;
            long groupId = 0;
            try
            {
                HttpWebRequest cfgReq = CreateLoopbackRequest(origin + "/api/config", "GET", 3000);
                using (HttpWebResponse resp = (HttpWebResponse)cfgReq.GetResponse())
                using (StreamReader r = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    Dictionary<string, object> cfg = Json.DeserializeObject(r.ReadToEnd()) as Dictionary<string, object>;
                    Dictionary<string, object> qq = cfg != null && cfg.ContainsKey("qq") ? cfg["qq"] as Dictionary<string, object> : null;
                    if (qq != null)
                    {
                        if (qq.ContainsKey("owner_qq") && qq["owner_qq"] != null) ownerQq = Convert.ToInt64(qq["owner_qq"]);
                        if (qq.ContainsKey("group_id") && qq["group_id"] != null) groupId = Convert.ToInt64(qq["group_id"]);
                    }
                }
            }
            catch (WebException wex)
            {
                ExtractHttpError(wex, out statusCode, out errorMessage);
                return;
            }
            catch (Exception ex)
            {
                errorMessage = ex.Message;
                return;
            }

            Dictionary<string, object> confirmBody = new Dictionary<string, object>();
            confirmBody["action"] = "shutdown";
            Dictionary<string, object> scope = new Dictionary<string, object>();
            scope["ownerQq"] = ownerQq;
            scope["groupId"] = groupId;
            confirmBody["scope"] = scope;
            if (force) confirmBody["force"] = true;

            string challenge = null;
            try
            {
                string grantJson = PostLocalJson(origin + "/api/control/confirm", origin, "control-confirm", Json.Serialize(confirmBody), 3000);
                Dictionary<string, object> grant = Json.DeserializeObject(grantJson) as Dictionary<string, object>;
                if (grant != null && grant.ContainsKey("ok") && Convert.ToBoolean(grant["ok"]) && grant.ContainsKey("challenge"))
                {
                    challenge = Convert.ToString(grant["challenge"]);
                }
                if (string.IsNullOrEmpty(challenge))
                {
                    errorMessage = "未取得关闭确认凭证";
                    return;
                }
            }
            catch (WebException wex)
            {
                ExtractHttpError(wex, out statusCode, out errorMessage);
                return;
            }
            catch (Exception ex)
            {
                errorMessage = ex.Message;
                return;
            }

            Dictionary<string, object> shutdownBody = new Dictionary<string, object>();
            shutdownBody["challenge"] = challenge;
            try
            {
                string shutJson = PostLocalJson(origin + "/api/shutdown", origin, "control-shutdown", Json.Serialize(shutdownBody), 3000);
                Dictionary<string, object> res = Json.DeserializeObject(shutJson) as Dictionary<string, object>;
                if (res == null || !res.ContainsKey("ok") || !Convert.ToBoolean(res["ok"]))
                {
                    errorMessage = "中枢未确认关闭";
                    return;
                }
                statusCode = 200;
            }
            catch (WebException wex)
            {
                ExtractHttpError(wex, out statusCode, out errorMessage);
            }
            catch (Exception ex)
            {
                errorMessage = ex.Message;
            }
        }

        private static string PostLocalJson(string url, string origin, string actionHeader, string jsonBody, int timeoutMs)
        {
            HttpWebRequest req = CreateLoopbackRequest(url, "POST", timeoutMs);
            req.ContentType = "application/json";
            req.Headers["Origin"] = origin;
            req.Headers["X-Dwell-Action"] = actionHeader;
            byte[] payload = Encoding.UTF8.GetBytes(jsonBody);
            req.ContentLength = payload.Length;
            using (Stream s = req.GetRequestStream())
            {
                s.Write(payload, 0, payload.Length);
            }
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (StreamReader r = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return r.ReadToEnd();
            }
        }

        private static void ExtractHttpError(WebException wex, out int statusCode, out string message)
        {
            statusCode = 0;
            message = wex.Message;
            HttpWebResponse resp = wex.Response as HttpWebResponse;
            if (resp == null) return;
            statusCode = (int)resp.StatusCode;
            try
            {
                using (Stream s = resp.GetResponseStream())
                {
                    if (s == null) return;
                    using (StreamReader r = new StreamReader(s, Encoding.UTF8))
                    {
                        string raw = r.ReadToEnd();
                        Dictionary<string, object> detail = Json.DeserializeObject(raw) as Dictionary<string, object>;
                        if (detail != null && detail.ContainsKey("error") && detail["error"] != null)
                        {
                            message = detail["error"].ToString();
                        }
                    }
                }
            }
            catch { }
        }

        public static string DefaultDesktopDir()
        {
            return Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        }

        public static string DefaultStartMenuDir()
        {
            return Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        }

        public static Dictionary<string, object> GetShortcutStatus(string rootDir, string desktopDir, string startMenuDir)
        {
            string exePath = GetExePath();
            string dDir = string.IsNullOrEmpty(desktopDir) ? DefaultDesktopDir() : desktopDir;
            string sDir = string.IsNullOrEmpty(startMenuDir) ? DefaultStartMenuDir() : startMenuDir;
            string desktopLnk = Path.Combine(dDir, "Dwell.lnk");
            string startMenuLnk = Path.Combine(sDir, "Dwell.lnk");

            ShortcutTargetInfo dInfo = InspectShortcut(desktopLnk, exePath);
            ShortcutTargetInfo sInfo = InspectShortcut(startMenuLnk, exePath);

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["supported"] = true;
            res["exePath"] = exePath;
            res["rootDir"] = rootDir;
            res["desktop"] = ShortcutToDict(dInfo);
            res["startMenu"] = ShortcutToDict(sInfo);
            return res;
        }

        public static Dictionary<string, object> InstallShortcuts(string rootDir, string desktopDir, string startMenuDir, bool createDesktop, bool createStartMenu)
        {
            string exePath = GetExePath();
            string dDir = string.IsNullOrEmpty(desktopDir) ? DefaultDesktopDir() : desktopDir;
            string sDir = string.IsNullOrEmpty(startMenuDir) ? DefaultStartMenuDir() : startMenuDir;

            if (createDesktop)
            {
                Directory.CreateDirectory(dDir);
                WriteShortcut(Path.Combine(dDir, "Dwell.lnk"), exePath, rootDir);
            }
            if (createStartMenu)
            {
                Directory.CreateDirectory(sDir);
                WriteShortcut(Path.Combine(sDir, "Dwell.lnk"), exePath, rootDir);
            }

            try { NativeMethods.SHChangeNotify(NativeMethods.SHCNE_ASSOCCHANGED, NativeMethods.SHCNF_IDLIST, IntPtr.Zero, IntPtr.Zero); } catch { }
            return GetShortcutStatus(rootDir, dDir, sDir);
        }

        public static Dictionary<string, object> UninstallShortcuts(string rootDir, string desktopDir, string startMenuDir)
        {
            string dDir = string.IsNullOrEmpty(desktopDir) ? DefaultDesktopDir() : desktopDir;
            string sDir = string.IsNullOrEmpty(startMenuDir) ? DefaultStartMenuDir() : startMenuDir;
            string desktopLnk = Path.Combine(dDir, "Dwell.lnk");
            string startMenuLnk = Path.Combine(sDir, "Dwell.lnk");

            if (File.Exists(desktopLnk)) File.Delete(desktopLnk);
            if (File.Exists(startMenuLnk)) File.Delete(startMenuLnk);

            try { NativeMethods.SHChangeNotify(NativeMethods.SHCNE_ASSOCCHANGED, NativeMethods.SHCNF_IDLIST, IntPtr.Zero, IntPtr.Zero); } catch { }
            return GetShortcutStatus(rootDir, dDir, sDir);
        }

        private static Dictionary<string, object> ShortcutToDict(ShortcutTargetInfo info)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["path"] = info.Path;
            d["exists"] = info.Exists;
            d["valid"] = info.Valid;
            return d;
        }

        private static ShortcutTargetInfo InspectShortcut(string lnkPath, string expectedTarget)
        {
            ShortcutTargetInfo info = new ShortcutTargetInfo
            {
                Path = lnkPath,
                Exists = File.Exists(lnkPath),
                Valid = false
            };
            if (!info.Exists) return info;

            object shell = null;
            object shortcut = null;
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                shell = Activator.CreateInstance(shellType);
                shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
                string target = shortcut.GetType().InvokeMember("TargetPath", BindingFlags.GetProperty, null, shortcut, null) as string;
                if (!string.IsNullOrEmpty(target))
                {
                    info.Valid = string.Equals(Path.GetFullPath(target), Path.GetFullPath(expectedTarget), StringComparison.OrdinalIgnoreCase);
                }
            }
            catch { }
            finally
            {
                if (shortcut != null) try { Marshal.FinalReleaseComObject(shortcut); } catch { }
                if (shell != null) try { Marshal.FinalReleaseComObject(shell); } catch { }
            }
            return info;
        }

        private static void WriteShortcut(string lnkPath, string exePath, string rootDir)
        {
            object shell = null;
            object shortcut = null;
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                shell = Activator.CreateInstance(shellType);
                shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
                Type scType = shortcut.GetType();
                scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { exePath });
                scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { rootDir });
                scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { exePath + ",0" });
                scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { "Dwell · QQ 群聊中枢" });
                scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
            }
            finally
            {
                if (shortcut != null) try { Marshal.FinalReleaseComObject(shortcut); } catch { }
                if (shell != null) try { Marshal.FinalReleaseComObject(shell); } catch { }
            }
        }
    }

    internal sealed class SplashForm : Form
    {
        private readonly Image _logo;
        private readonly bool _dark;
        private readonly System.Windows.Forms.Timer _animTimer;
        private string _statusText = "正在启动 Dwell…";
        private float _progressPhase = 0f;
        private double _targetOpacity = 0.99;
        private bool _closingSmoothly = false;
        private readonly float _dpiScale;

        public SplashForm(bool? forceDark = null)
        {
            _dark = forceDark.HasValue ? forceDark.Value : !DwellHelpers.IsWindowsLightTheme();
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ShowInTaskbar = false;
            TopMost = true;
            DoubleBuffered = true;
            BackColor = _dark ? Color.FromArgb(14, 18, 30) : Color.FromArgb(247, 249, 253);
            Opacity = 0.0;
            Text = "正在启动 Dwell";

            using (Graphics g = CreateGraphics())
            {
                _dpiScale = g.DpiX / 96f;
            }
            Size = new Size((int)Math.Round(384 * _dpiScale), (int)Math.Round(232 * _dpiScale));
            _logo = DwellHelpers.LoadSplashLogoImage(_dark);

            KeyPreview = true;
            KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Escape)
                {
                    FadeOutAndClose();
                }
            };

            _animTimer = new System.Windows.Forms.Timer();
            _animTimer.Interval = 16;
            _animTimer.Tick += OnAnimTick;
            _animTimer.Start();
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ClassStyle |= NativeMethods.CS_DROPSHADOW;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int pref = NativeMethods.DWMWCP_ROUND;
                NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_WINDOW_CORNER_PREFERENCE, ref pref, sizeof(int));
            }
            catch { }
            ApplyRoundedRegion();
        }

        private void ApplyRoundedRegion()
        {
            int radius = (int)Math.Round(18 * _dpiScale);
            using (GraphicsPath path = CreateRoundedRect(new Rectangle(0, 0, Width, Height), radius))
            {
                Region = new Region(path);
            }
        }

        public void SetStatus(string text)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action<string>(SetStatus), text); } catch { }
                return;
            }
            _statusText = text;
            Invalidate();
        }

        public void FadeOutAndClose()
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(FadeOutAndClose)); } catch { }
                return;
            }
            _closingSmoothly = true;
            _targetOpacity = 0.0;
        }

        private void OnAnimTick(object sender, EventArgs e)
        {
            _progressPhase = (_progressPhase + 0.018f) % 1.0f;
            if (_closingSmoothly)
            {
                if (Opacity > 0.06)
                {
                    Opacity = Math.Max(0.0, Opacity - 0.14);
                }
                else
                {
                    _animTimer.Stop();
                    Close();
                    return;
                }
            }
            else if (Opacity < _targetOpacity)
            {
                Opacity = Math.Min(_targetOpacity, Opacity + 0.12);
            }
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;

            float s = _dpiScale;
            Rectangle rect = new Rectangle(0, 0, Width, Height);

            if (_dark)
            {
                // Sleek dark titanium twilight card matching Dwell Dark Mode
                using (LinearGradientBrush bg = new LinearGradientBrush(
                    rect,
                    Color.FromArgb(24, 30, 48),
                    Color.FromArgb(11, 13, 20),
                    135f))
                {
                    g.FillRectangle(bg, rect);
                }

                using (GraphicsPath glowPath = new GraphicsPath())
                {
                    glowPath.AddEllipse((int)(-40 * s), (int)(-55 * s), (int)(260 * s), (int)(175 * s));
                    using (PathGradientBrush pgb = new PathGradientBrush(glowPath))
                    {
                        pgb.CenterColor = Color.FromArgb(52, 82, 148, 255);
                        pgb.SurroundColors = new Color[] { Color.FromArgb(0, 82, 148, 255) };
                        g.FillPath(pgb, glowPath);
                    }
                }

                using (GraphicsPath glowPath2 = new GraphicsPath())
                {
                    glowPath2.AddEllipse(Width - (int)(190 * s), Height - (int)(105 * s), (int)(230 * s), (int)(150 * s));
                    using (PathGradientBrush pgb2 = new PathGradientBrush(glowPath2))
                    {
                        pgb2.CenterColor = Color.FromArgb(40, 255, 184, 76);
                        pgb2.SurroundColors = new Color[] { Color.FromArgb(0, 255, 184, 76) };
                        g.FillPath(pgb2, glowPath2);
                    }
                }
            }
            else
            {
                // Crisp frosted porcelain day card matching Dwell Light Mode
                using (LinearGradientBrush bg = new LinearGradientBrush(
                    rect,
                    Color.FromArgb(255, 255, 255),
                    Color.FromArgb(238, 243, 251),
                    135f))
                {
                    g.FillRectangle(bg, rect);
                }

                using (GraphicsPath glowPath = new GraphicsPath())
                {
                    glowPath.AddEllipse((int)(-30 * s), (int)(-60 * s), (int)(280 * s), (int)(170 * s));
                    using (PathGradientBrush pgb = new PathGradientBrush(glowPath))
                    {
                        pgb.CenterColor = Color.FromArgb(48, 96, 178, 255);
                        pgb.SurroundColors = new Color[] { Color.FromArgb(0, 96, 178, 255) };
                        g.FillPath(pgb, glowPath);
                    }
                }
            }

            // Crisp border
            int radius = (int)Math.Round(18 * s);
            Color borderColor = _dark ? Color.FromArgb(68, 167, 189, 255) : Color.FromArgb(212, 221, 236);
            using (GraphicsPath border = CreateRoundedRect(new Rectangle(1, 1, Width - 3, Height - 3), Math.Max(1, radius - 1)))
            using (Pen pen = new Pen(borderColor, 1.2f * s))
            {
                g.DrawPath(pen, border);
            }

            // Centered Dwell Arch logo
            int iconSize = (int)Math.Round(70 * s);
            int iconX = (Width - iconSize) / 2;
            int iconY = (int)Math.Round(24 * s);
            if (_logo != null)
            {
                g.DrawImage(_logo, new Rectangle(iconX, iconY, iconSize, iconSize));
            }

            // Brand Title: Dwell
            Color titleColor = _dark ? Color.FromArgb(246, 248, 255) : Color.FromArgb(22, 26, 38);
            Color subColor = _dark ? Color.FromArgb(164, 178, 214) : Color.FromArgb(98, 108, 130);
            using (Font titleFont = CreateFont("Segoe UI Semibold", 17f, FontStyle.Bold))
            using (SolidBrush titleBrush = new SolidBrush(titleColor))
            using (StringFormat center = new StringFormat { Alignment = StringAlignment.Center })
            {
                g.DrawString("Dwell", titleFont, titleBrush, new RectangleF(0, iconY + iconSize + 10 * s, Width, 30 * s), center);
            }

            // Subtitle / live stage
            using (Font subFont = CreateFont("Microsoft YaHei UI", 9.2f, FontStyle.Regular))
            using (SolidBrush subBrush = new SolidBrush(subColor))
            using (StringFormat center = new StringFormat { Alignment = StringAlignment.Center })
            {
                g.DrawString(_statusText, subFont, subBrush, new RectangleF(18 * s, iconY + iconSize + 44 * s, Width - 36 * s, 24 * s), center);
            }

            // Sleek animated progress track
            float barW = Width - 96 * s;
            float barH = Math.Max(4f, 4.5f * s);
            float barX = (Width - barW) / 2f;
            float barY = Height - 32 * s;
            Color trackColor = _dark ? Color.FromArgb(40, 255, 255, 255) : Color.FromArgb(218, 226, 240);
            using (GraphicsPath track = CreateRoundedRectF(new RectangleF(barX, barY, barW, barH), barH / 2f))
            using (SolidBrush trackBrush = new SolidBrush(trackColor))
            {
                g.FillPath(trackBrush, track);
                g.SetClip(track);

                float segW = barW * 0.42f;
                float segX = barX - segW + (_progressPhase * (barW + segW));
                RectangleF segRect = new RectangleF(segX, barY, segW, barH);
                Color c1 = _dark ? Color.FromArgb(88, 152, 255) : Color.FromArgb(43, 123, 233);
                Color c2 = _dark ? Color.FromArgb(255, 198, 96) : Color.FromArgb(96, 179, 255);
                using (LinearGradientBrush segBrush = new LinearGradientBrush(segRect, c1, c2, 0f))
                using (GraphicsPath segPath = CreateRoundedRectF(segRect, barH / 2f))
                {
                    g.FillPath(segBrush, segPath);
                }
                g.ResetClip();
            }
        }

        private static Font CreateFont(string preferred, float pt, FontStyle style)
        {
            try { return new Font(preferred, pt, style, GraphicsUnit.Point); }
            catch { return new Font(SystemFonts.MessageBoxFont.FontFamily, pt, style, GraphicsUnit.Point); }
        }

        private static GraphicsPath CreateRoundedRect(Rectangle bounds, int radius)
        {
            return CreateRoundedRectF(new RectangleF(bounds.X, bounds.Y, bounds.Width, bounds.Height), radius);
        }

        private static GraphicsPath CreateRoundedRectF(RectangleF bounds, float radius)
        {
            float d = radius * 2f;
            GraphicsPath path = new GraphicsPath();
            if (d <= 0.5f)
            {
                path.AddRectangle(bounds);
                return path;
            }
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_animTimer != null) _animTimer.Dispose();
                if (_logo != null) _logo.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class DwellTrayContext : ApplicationContext
    {
        private readonly int _parentPid;
        private readonly string _url;
        private readonly string _logDir;
        private readonly string _rootDir;
        private readonly NotifyIcon _tray;
        private readonly Icon _icon;
        private readonly System.Windows.Forms.Timer _watchTimer;

        public DwellTrayContext(int parentPid, string url, string logDir, string rootDir)
        {
            _parentPid = parentPid;
            _url = url;
            _logDir = logDir;
            _rootDir = rootDir;
            _icon = DwellHelpers.LoadAppIcon(SystemInformation.SmallIconSize);

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.ShowImageMargin = false;
            menu.Font = new Font("Microsoft YaHei UI", 9f);

            ToolStripMenuItem miOpenApp = new ToolStripMenuItem("打开 Dwell（独立窗口）");
            miOpenApp.Font = new Font(menu.Font, FontStyle.Bold);
            miOpenApp.Click += delegate { OpenOrFocus(true); };
            menu.Items.Add(miOpenApp);

            ToolStripMenuItem miOpenBrowser = new ToolStripMenuItem("在浏览器标签页打开");
            miOpenBrowser.Click += delegate { DwellHelpers.OpenDwellConsole(_url, false); };
            menu.Items.Add(miOpenBrowser);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem miShortcuts = new ToolStripMenuItem("创建 / 更新桌面与开始菜单快捷方式");
            miShortcuts.Click += OnCreateShortcuts;
            menu.Items.Add(miShortcuts);

            ToolStripMenuItem miLogs = new ToolStripMenuItem("打开日志目录");
            miLogs.Click += delegate
            {
                if (!string.IsNullOrEmpty(_logDir) && Directory.Exists(_logDir))
                {
                    try { Process.Start("explorer.exe", _logDir); } catch { }
                }
            };
            menu.Items.Add(miLogs);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem miExit = new ToolStripMenuItem("关闭中枢与桥接");
            miExit.Click += OnExitClick;
            menu.Items.Add(miExit);

            _tray = new NotifyIcon();
            _tray.Icon = _icon;
            _tray.Text = "Dwell · QQ 群聊中枢";
            _tray.ContextMenuStrip = menu;
            _tray.Visible = true;
            _tray.DoubleClick += delegate { OpenOrFocus(true); };

            _watchTimer = new System.Windows.Forms.Timer();
            _watchTimer.Interval = 1500;
            _watchTimer.Tick += delegate
            {
                if (_parentPid > 0)
                {
                    try
                    {
                        Process p = Process.GetProcessById(_parentPid);
                        if (p.HasExited) CleanupAndExit();
                    }
                    catch
                    {
                        CleanupAndExit();
                    }
                }
            };
            _watchTimer.Start();
        }

        private void OpenOrFocus(bool preferApp)
        {
            if (DwellHelpers.TryFocusExistingDwellWindow(IntPtr.Zero)) return;
            DwellHelpers.OpenDwellConsole(_url, preferApp);
        }

        private void OnCreateShortcuts(object sender, EventArgs e)
        {
            try
            {
                DwellHelpers.InstallShortcuts(_rootDir, null, null, true, true);
                _tray.ShowBalloonTip(3000, "Dwell", "已创建桌面与开始菜单快捷方式。", ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                MessageBox.Show("创建快捷方式失败：" + ex.Message, "Dwell", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnExitClick(object sender, EventArgs e)
        {
            int status;
            string err;
            DwellHelpers.RequestHubShutdown(_url, false, out status, out err);
            if (status == 200)
            {
                CleanupAndExit();
                return;
            }

            if (status == 409 && !string.Equals(err, "中枢正在关闭", StringComparison.Ordinal))
            {
                string reason = string.IsNullOrEmpty(err) ? "当前仍有消息、回复或授权正在处理。" : err;
                string prompt = reason + "\n\n强制退出将中断当前任务并停止中枢与本地桥接。是否仍要强制退出？";
                DialogResult ans = MessageBox.Show(
                    prompt,
                    "存在正在进行的任务",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2);
                if (ans != DialogResult.Yes) return;

                int forceStatus;
                string forceErr;
                DwellHelpers.RequestHubShutdown(_url, true, out forceStatus, out forceErr);
                if (forceStatus == 200)
                {
                    CleanupAndExit();
                    return;
                }
                string fMsg = string.IsNullOrEmpty(forceErr) ? "强制退出失败，请在控制台检查中枢状态。" : forceErr;
                MessageBox.Show(fMsg, "未关闭中枢", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            string msg = string.IsNullOrEmpty(err) ? "中枢未确认关闭，请在控制台检查是否仍有消息或授权正在处理。" : err;
            MessageBox.Show(msg, "未关闭中枢", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        private void CleanupAndExit()
        {
            try { _watchTimer.Stop(); } catch { }
            try { _tray.Visible = false; _tray.Dispose(); } catch { }
            try { _icon.Dispose(); } catch { }
            ExitThread();
        }
    }

    internal static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            NativeMethods.EnableDpiAwareness();
            try { NativeMethods.SetCurrentProcessExplicitAppUserModelID("Dwell.Desktop.Hub"); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool silent = HasFlag(args, "--silent") || HasFlag(args, "--autostart");
            bool forceBrowser = HasFlag(args, "--browser");
            bool forceApp = HasFlag(args, "--app");
            bool trayMode = HasFlag(args, "--tray");
            bool installShortcuts = HasFlag(args, "--install-shortcuts");
            bool uninstallShortcuts = HasFlag(args, "--uninstall-shortcuts");
            bool shortcutStatus = HasFlag(args, "--shortcut-status");
            bool desktopOnly = HasFlag(args, "--desktop-only");
            bool startMenuOnly = HasFlag(args, "--start-menu-only");
            bool jsonOut = HasFlag(args, "--json");
            bool stopMode = HasFlag(args, "--stop");
            bool showVersion = HasFlag(args, "--version");
            bool showHelp = HasFlag(args, "--help") || HasFlag(args, "-h");
            string previewSplash = GetOption(args, "--preview-splash");

            string rootOverride = GetOption(args, "--root");
            string desktopDir = GetOption(args, "--desktop-dir");
            string startMenuDir = GetOption(args, "--start-menu-dir");
            string rootDir = DwellHelpers.ResolveRootDir(rootOverride);

            if (showVersion)
            {
                WriteCliLine("Dwell Launcher 1.0.0");
                return 0;
            }

            if (showHelp)
            {
                WriteCliLine("Dwell Launcher — Dwell · QQ 群聊中枢启动器\n" +
                    "  (default)             智能启动中枢并打开独立窗口（已运行时直接聚焦）\n" +
                    "  --app                 强制以独立应用窗口模式打开\n" +
                    "  --browser             在默认浏览器标签页中打开\n" +
                    "  --silent              后台静默启动（用于开机自启，不弹窗口）\n" +
                    "  --install-shortcuts   创建桌面与开始菜单快捷方式\n" +
                    "  --uninstall-shortcuts 移除桌面与开始菜单快捷方式\n" +
                    "  --shortcut-status     查看快捷方式状态（支持 --json）\n" +
                    "  --stop                安全请求关闭正在运行的中枢\n" +
                    "  --tray                以系统托盘常驻模式运行");
                return 0;
            }

            if (!string.IsNullOrEmpty(previewSplash))
            {
                int ms = 1800;
                int.TryParse(previewSplash, out ms);
                ms = Math.Max(300, Math.Min(ms, 10000));
                using (SplashForm splash = new SplashForm())
                {
                    splash.SetStatus("正在启动 Dwell 中枢服务…");
                    System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
                    t.Interval = ms;
                    t.Tick += delegate { t.Stop(); splash.FadeOutAndClose(); };
                    t.Start();
                    Application.Run(splash);
                }
                return 0;
            }

            if (shortcutStatus)
            {
                try
                {
                    Dictionary<string, object> st = DwellHelpers.GetShortcutStatus(rootDir, desktopDir, startMenuDir);
                    WriteCliLine(jsonOut ? DwellHelpers.Json.Serialize(st) : "Dwell shortcuts inspected.");
                    return 0;
                }
                catch (Exception ex)
                {
                    WriteCliError(jsonOut, ex.Message);
                    return 1;
                }
            }

            if (installShortcuts)
            {
                try
                {
                    bool makeDesktop = !startMenuOnly;
                    bool makeStartMenu = !desktopOnly;
                    Dictionary<string, object> st = DwellHelpers.InstallShortcuts(rootDir, desktopDir, startMenuDir, makeDesktop, makeStartMenu);
                    if (jsonOut)
                    {
                        WriteCliLine(DwellHelpers.Json.Serialize(st));
                    }
                    else
                    {
                        MessageBox.Show("已成功创建 Dwell 桌面与开始菜单快捷方式！", "Dwell", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    return 0;
                }
                catch (Exception ex)
                {
                    if (jsonOut) WriteCliError(true, ex.Message);
                    else MessageBox.Show("创建快捷方式失败：" + ex.Message, "Dwell", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
            }

            if (uninstallShortcuts)
            {
                try
                {
                    Dictionary<string, object> st = DwellHelpers.UninstallShortcuts(rootDir, desktopDir, startMenuDir);
                    if (jsonOut) WriteCliLine(DwellHelpers.Json.Serialize(st));
                    else MessageBox.Show("已移除 Dwell 快捷方式。", "Dwell", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return 0;
                }
                catch (Exception ex)
                {
                    if (jsonOut) WriteCliError(true, ex.Message);
                    else MessageBox.Show("移除快捷方式失败：" + ex.Message, "Dwell", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
            }

            if (trayMode)
            {
                int parentPid = 0;
                int.TryParse(GetOption(args, "--parent-pid") ?? "0", out parentPid);
                string url = GetOption(args, "--url") ?? DwellHelpers.ReadHubEndpoint(rootDir).UiUrl;
                string logDir = GetOption(args, "--log-dir") ?? Path.Combine(rootDir, "logs");
                using (DwellTrayContext ctx = new DwellTrayContext(parentPid, url, logDir, rootDir))
                {
                    Application.Run(ctx);
                }
                return 0;
            }

            if (stopMode)
            {
                HubEndpoint ep = DwellHelpers.ReadHubEndpoint(rootDir);
                int code;
                string err;
                DwellHelpers.RequestHubShutdown(ep.UiUrl, false, out code, out err);
                if (code == 200)
                {
                    WriteCliLine("Dwell shutdown requested.");
                    return 0;
                }
                WriteCliError(jsonOut, err ?? "Dwell is not running or declined shutdown.");
                return 1;
            }

            bool preferAppWindow = forceApp || !forceBrowser;
            return RunLauncher(rootDir, silent, preferAppWindow);
        }

        private static int RunLauncher(string rootDir, bool silent, bool preferAppWindow)
        {
            string hubScript = Path.Combine(rootDir, "hub.mjs");
            if (!File.Exists(hubScript))
            {
                if (!silent)
                {
                    MessageBox.Show(
                        "未在当前目录找到 hub.mjs：\n" + rootDir + "\n\n请确保 Dwell.exe 位于 Dwell 项目根目录中。",
                        "Dwell 启动失败",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                }
                return 1;
            }

            HubEndpoint endpoint = DwellHelpers.ReadHubEndpoint(rootDir);

            // Fast path: hub already running -> zero splash, immediately focus or open!
            if (DwellHelpers.IsHubRunning(endpoint.UiUrl, 450))
            {
                if (!silent)
                {
                    if (!DwellHelpers.TryFocusExistingDwellWindow(IntPtr.Zero))
                    {
                        DwellHelpers.OpenDwellConsole(endpoint.UiUrl, preferAppWindow);
                    }
                }
                return 0;
            }

            bool createdMutex;
            using (Mutex bootMutex = new Mutex(true, DwellHelpers.GetBootMutexName(rootDir), out createdMutex))
            {
                if (!createdMutex)
                {
                    // Another launcher instance is already starting Dwell; wait briefly for readiness
                    for (int i = 0; i < 40; i++)
                    {
                        Thread.Sleep(150);
                        if (DwellHelpers.IsHubRunning(endpoint.UiUrl, 300))
                        {
                            if (!silent && !DwellHelpers.TryFocusExistingDwellWindow(IntPtr.Zero))
                            {
                                DwellHelpers.OpenDwellConsole(endpoint.UiUrl, preferAppWindow);
                            }
                            return 0;
                        }
                    }
                    return 0;
                }

                if (silent)
                {
                    return BootHubHeadless(rootDir, endpoint);
                }

                return BootHubWithSplash(rootDir, endpoint, preferAppWindow);
            }
        }

        private static int BootHubHeadless(string rootDir, HubEndpoint endpoint)
        {
            NodeCheckResult node = DwellHelpers.FindValidNode();
            if (!node.Ok) return 1;
            Process proc = SpawnHubProcess(node.ExecutablePath, rootDir);
            if (proc == null) return 1;
            // Wait up to 10s so boot mutex protects rapid duplicate invocations
            DateTime deadline = DateTime.UtcNow.AddSeconds(10);
            while (DateTime.UtcNow < deadline)
            {
                if (DwellHelpers.IsHubRunning(endpoint.UiUrl, 300)) return 0;
                if (proc.HasExited) return proc.ExitCode;
                Thread.Sleep(150);
            }
            return 0;
        }

        private static int BootHubWithSplash(string rootDir, HubEndpoint endpoint, bool preferAppWindow)
        {
            int exitCode = 0;
            string fatalTitle = null;
            string fatalBody = null;
            bool offerNodeDownload = false;
            bool offerOpenLogs = false;

            using (SplashForm splash = new SplashForm())
            {
                Thread worker = new Thread(delegate()
                {
                    try
                    {
                        splash.SetStatus("正在检查运行环境…");
                        NodeCheckResult node = DwellHelpers.FindValidNode();
                        if (!node.Ok)
                        {
                            fatalTitle = "需要 Node.js 22 LTS";
                            fatalBody = node.ErrorMessage + "\n\n是否现在打开 Node.js 官网下载安装？";
                            offerNodeDownload = true;
                            exitCode = 1;
                            splash.FadeOutAndClose();
                            return;
                        }

                        splash.SetStatus("正在启动 Dwell 中枢服务…");
                        Process hubProc = SpawnHubProcess(node.ExecutablePath, rootDir);
                        if (hubProc == null)
                        {
                            fatalTitle = "Dwell 启动失败";
                            fatalBody = "无法拉起 Node.js 进程，请检查本机环境与权限。";
                            exitCode = 1;
                            splash.FadeOutAndClose();
                            return;
                        }

                        splash.SetStatus("等待本地控制台就绪…");
                        DateTime deadline = DateTime.UtcNow.AddSeconds(20);
                        bool ready = false;
                        while (DateTime.UtcNow < deadline)
                        {
                            if (DwellHelpers.IsHubRunning(endpoint.UiUrl, 350))
                            {
                                ready = true;
                                break;
                            }
                            if (hubProc.HasExited)
                            {
                                // Double-check in case another instance grabbed the port right before us
                                if (DwellHelpers.IsHubRunning(endpoint.UiUrl, 350))
                                {
                                    ready = true;
                                    break;
                                }
                                string snippet = DwellHelpers.ReadRecentLogSnippet(rootDir);
                                fatalTitle = "Dwell 启动失败";
                                fatalBody = "中枢进程提前退出（退出码 " + hubProc.ExitCode + "）。" +
                                    (string.IsNullOrEmpty(snippet) ? "" : "\n\n最近日志：\n" + snippet) +
                                    "\n\n是否打开日志目录查看详情？";
                                offerOpenLogs = true;
                                exitCode = 1;
                                splash.FadeOutAndClose();
                                return;
                            }
                            Thread.Sleep(120);
                        }

                        if (!ready)
                        {
                            fatalTitle = "Dwell 响应超时";
                            fatalBody = "等待本地控制台（" + endpoint.UiUrl + "）就绪超时。\n\n是否打开日志目录查看运行状态？";
                            offerOpenLogs = true;
                            exitCode = 1;
                            splash.FadeOutAndClose();
                            return;
                        }

                        splash.SetStatus("Dwell 已就绪，正在打开控制台…");
                        if (!DwellHelpers.TryFocusExistingDwellWindow(splash.Handle))
                        {
                            DwellHelpers.OpenDwellConsole(endpoint.UiUrl, preferAppWindow);
                        }
                        Thread.Sleep(380);
                        splash.FadeOutAndClose();
                    }
                    catch (Exception ex)
                    {
                        fatalTitle = "Dwell 启动异常";
                        fatalBody = ex.Message;
                        exitCode = 1;
                        splash.FadeOutAndClose();
                    }
                });
                worker.IsBackground = true;
                worker.Start();

                Application.Run(splash);
                worker.Join(1000);
            }

            if (fatalTitle != null)
            {
                if (offerNodeDownload)
                {
                    DialogResult r = MessageBox.Show(fatalBody, fatalTitle, MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                    if (r == DialogResult.Yes)
                    {
                        try { Process.Start(new ProcessStartInfo("https://nodejs.org/") { UseShellExecute = true }); } catch { }
                    }
                }
                else if (offerOpenLogs)
                {
                    DialogResult r = MessageBox.Show(fatalBody, fatalTitle, MessageBoxButtons.YesNo, MessageBoxIcon.Error);
                    if (r == DialogResult.Yes)
                    {
                        string logDir = Path.Combine(rootDir, "logs");
                        if (Directory.Exists(logDir))
                        {
                            try { Process.Start("explorer.exe", logDir); } catch { }
                        }
                    }
                }
                else
                {
                    MessageBox.Show(fatalBody, fatalTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            }

            return exitCode;
        }

        private static Process SpawnHubProcess(string nodeExe, string rootDir)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(nodeExe, "hub.mjs");
                psi.WorkingDirectory = rootDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                return Process.Start(psi);
            }
            catch
            {
                return null;
            }
        }

        private static bool HasFlag(string[] args, string flag)
        {
            foreach (string a in args)
            {
                if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static string GetOption(string[] args, string name)
        {
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (string.Equals(a, name, StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    return args[i + 1];
                }
                if (a.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase))
                {
                    return a.Substring(name.Length + 1);
                }
            }
            return null;
        }

        private static void WriteCliLine(string text)
        {
            try { NativeMethods.AttachConsole(-1); } catch { }
            try { Console.Out.WriteLine(text); } catch { }
        }

        private static void WriteCliError(bool jsonOut, string message)
        {
            if (jsonOut)
            {
                Dictionary<string, object> err = new Dictionary<string, object>();
                err["ok"] = false;
                err["error"] = message;
                WriteCliLine(DwellHelpers.Json.Serialize(err));
            }
            else
            {
                try { NativeMethods.AttachConsole(-1); } catch { }
                try { Console.Error.WriteLine(message); } catch { }
            }
        }
    }
}
