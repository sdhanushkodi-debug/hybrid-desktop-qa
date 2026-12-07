<#
  Posts WM_CLOSE to any visible native dialog (#32770) owned by the target desktop process.
  Runs inside an interactive scheduled-task desktop session on Windows.
#>
param(
  [string]$ProcessName = 'Application',
  [string]$LogPath = "$env:TEMP\close_dialogs_log.txt"
)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public class NativeDialogCloser {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);

  public static int CloseAll(uint[] pids) {
    int count = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      StringBuilder sb = new StringBuilder(64);
      GetClassName(h, sb, 64);
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (sb.ToString() == "#32770" && IsWindowVisible(h) && Array.IndexOf(pids, pid) >= 0) {
        PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
        count++;
      }
      return true;
    }, IntPtr.Zero);
    return count;
  }
}
"@

$pids = @(Get-Process $ProcessName -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id })
$n = if ($pids.Count -gt 0) { [NativeDialogCloser]::CloseAll($pids) } else { 0 }
Add-Content -Path $LogPath -Value "closed $n"
Add-Content -Path $LogPath -Value "done"
