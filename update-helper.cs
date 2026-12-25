// Windowed (.NET Framework) update handoff. Electron starts us after exiting.
// Run outside the install tree so setup can replace every application file.
using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;

internal static class UpdateHelper {
    static string Env(string key) { return Environment.GetEnvironmentVariable(key); }
    static readonly string LogPath = Path.Combine(Env("LOCALAPPDATA") ?? Path.GetTempPath(), "SG-Harness-update.log");

    static void Log(string line) {
        try { File.AppendAllText(LogPath, DateTime.Now.ToString("s") + " " + line + Environment.NewLine); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    static bool WaitForWindow(string exe, int seconds) {
        int session = Process.GetCurrentProcess().SessionId;
        for (int i = 0; i < seconds * 4; i++) {
            foreach (Process proc in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(exe))) {
                using (proc) {
                    try {
                        if (proc.SessionId == session && proc.MainWindowHandle != IntPtr.Zero &&
                            String.Equals(proc.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase)) {
                            Log("Updated window visible");
                            return true;
                        }
                    } catch (InvalidOperationException) { }
                      catch (System.ComponentModel.Win32Exception) { }
                }
            }
            Thread.Sleep(250);
        }
        return false;
    }

    static void Install(string setup, string expected) {
        // Keep the verified file locked against replacement until setup exits.
        using (var input = File.Open(setup, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var sha = SHA256.Create()) {
            var actual = BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "");
            if (!String.Equals(actual, expected, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("安装包校验失败");
            Log("Verified installer");
            var flags = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOCLOSEAPPLICATIONS /LOG=\"" + LogPath + ".setup\"";
            using (var proc = Process.Start(new ProcessStartInfo(setup, flags) {
                WorkingDirectory = Path.GetDirectoryName(setup), UseShellExecute = false, CreateNoWindow = true
            })) {
                proc.WaitForExit();
                Log("Installer exit " + proc.ExitCode);
                if (proc.ExitCode != 0) throw new IOException("安装未完成");
            }
        }
        var dir = Path.GetDirectoryName(setup);
        if (Env("SGH_TEMP") == "1" && Path.GetFileName(dir) == "sg-harness-update-" + expected) {
            try { File.Delete(setup); Directory.Delete(dir, false); }
            catch (Exception e) { Log("Cleanup: " + e.Message); }
        }
    }

    [STAThread]
    static int Main() {
        if (String.IsNullOrEmpty(Env("SGH_SETUP"))) return 1;
        try { Install(Env("SGH_SETUP"), Env("SGH_HASH")); }
        catch (Exception e) {
            Log("Installation failed: " + e.Message);
            MessageBox.Show("更新失败，请关闭 SG Harness 后重试。" + e.Message, "SG Harness");
            return 1;
        }
        if (Env("SGH_RESTART") != "1") return 0;
        string exe = Env("SGH_EXE");
        foreach (string key in new[]{"SETUP","HASH","EXE","TEMP","RESTART","RESTART_V2","WAIT_WINDOW"})
            Environment.SetEnvironmentVariable("SGH_" + key, null);
        // Inno normally starts the app via Explorer. Retry only if no window appeared.
        if (WaitForWindow(exe, 10)) return 0;
        for (int i = 0; i < 2; i++) {
            try {
                Log("Opening updated app");
                using (Process.Start(new ProcessStartInfo(exe, "--sg-after-update") {
                    WorkingDirectory = Path.GetDirectoryName(exe), UseShellExecute = false, CreateNoWindow = true
                })) { }
            } catch (Exception e) { Log("Restart: " + e.Message); }
            if (WaitForWindow(exe, 15)) return 0;
        }
        MessageBox.Show("更新已安装，请从开始菜单打开 SG Harness。", "SG Harness");
        return 2;
    }
}
