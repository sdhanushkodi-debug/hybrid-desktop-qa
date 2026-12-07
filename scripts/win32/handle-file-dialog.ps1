<#
  Win32 Native File Picker Dialog Handler (#32770)
  Runs inside an interactive Windows desktop session (e.g. via Scheduled Task).
  Automates standard Windows Open/Save file dialogs using Win32 P/Invoke
  (EnumWindows, FindWindowEx, WM_SETTEXT, BM_CLICK, VK_RETURN).
#>
param(
    [Parameter(Mandatory=$false)]
    [string]$FilePath,
    [string]$LogPath = "$env:TEMP\file_dialog_action_log.txt",
    [int]$TimeoutSeconds = 30
)

if (-not $FilePath -or $FilePath -eq "") {
    $fallbackTarget = Join-Path $env:TEMP 'target_file_to_open.txt'
    if (Test-Path $fallbackTarget) {
        $FilePath = (Get-Content -LiteralPath $fallbackTarget -Raw).Trim()
    }
}

function Log($m) {
    $ts = (Get-Date).ToString("HH:mm:ss.fff")
    $line = "[$ts] $m"
    Write-Host $line
    Add-Content -Path $LogPath -Value $line -ErrorAction SilentlyContinue
}

"" | Out-File -FilePath $LogPath -Encoding utf8 -ErrorAction SilentlyContinue
Log "Starting File Picker Dialog Handler (polling for dialog)..."

$code = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public class Win32FileDialog {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr FindWindowEx(IntPtr parentHandle, IntPtr childAfter, string className, string windowTitle);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam);

    [DllImport("user32.dll")]
    public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    public const uint WM_SETTEXT = 0x000C;
    public const uint BM_CLICK   = 0x00F5;
    public const uint WM_KEYDOWN = 0x0100;
    public const uint WM_KEYUP   = 0x0101;
    public const int  VK_RETURN  = 0x0D;

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    public static IntPtr FoundDialogHwnd = IntPtr.Zero;
    public static string FoundDialogTitle = "";

    public static bool FindFileDialog() {
        FoundDialogHwnd = IntPtr.Zero;
        EnumWindows((hWnd, lParam) => {
            if (IsWindowVisible(hWnd)) {
                StringBuilder sbClass = new StringBuilder(256);
                GetClassName(hWnd, sbClass, 256);
                string cls = sbClass.ToString();

                StringBuilder sbText = new StringBuilder(256);
                GetWindowText(hWnd, sbText, 256);
                string text = sbText.ToString();

                if (cls == "#32770" && (text.IndexOf("Open", StringComparison.OrdinalIgnoreCase) >= 0 || text.IndexOf("Select", StringComparison.OrdinalIgnoreCase) >= 0)) {
                    IntPtr edit = FindWindowEx(hWnd, IntPtr.Zero, "Edit", null);
                    if (edit == IntPtr.Zero) {
                        IntPtr comboEx = FindWindowEx(hWnd, IntPtr.Zero, "ComboBoxEx32", null);
                        if (comboEx != IntPtr.Zero) {
                            IntPtr combo = FindWindowEx(comboEx, IntPtr.Zero, "ComboBox", null);
                            if (combo != IntPtr.Zero) {
                                edit = FindWindowEx(combo, IntPtr.Zero, "Edit", null);
                            }
                        }
                    }
                    if (edit != IntPtr.Zero) {
                        FoundDialogHwnd = hWnd;
                        FoundDialogTitle = text;
                        return false;
                    }
                }
            }
            return true;
        }, IntPtr.Zero);
        return FoundDialogHwnd != IntPtr.Zero;
    }

    public static string HandleDialog(IntPtr dlgHwnd, string targetFilePath) {
        SetForegroundWindow(dlgHwnd);
        System.Threading.Thread.Sleep(200);

        IntPtr edit = FindWindowEx(dlgHwnd, IntPtr.Zero, "Edit", null);
        if (edit == IntPtr.Zero) {
            IntPtr comboEx = FindWindowEx(dlgHwnd, IntPtr.Zero, "ComboBoxEx32", null);
            if (comboEx != IntPtr.Zero) {
                IntPtr combo = FindWindowEx(comboEx, IntPtr.Zero, "ComboBox", null);
                if (combo != IntPtr.Zero) {
                    edit = FindWindowEx(combo, IntPtr.Zero, "Edit", null);
                }
            }
        }
        if (edit == IntPtr.Zero) return "Edit control not found";

        SendMessage(edit, WM_SETTEXT, IntPtr.Zero, targetFilePath);
        System.Threading.Thread.Sleep(250);

        PostMessage(edit, WM_KEYDOWN, (IntPtr)VK_RETURN, IntPtr.Zero);
        PostMessage(edit, WM_KEYUP, (IntPtr)VK_RETURN, IntPtr.Zero);
        System.Threading.Thread.Sleep(200);

        IntPtr btnOpen = FindWindowEx(dlgHwnd, IntPtr.Zero, "Button", "&Open");
        if (btnOpen == IntPtr.Zero) btnOpen = FindWindowEx(dlgHwnd, IntPtr.Zero, "Button", "Open");
        if (btnOpen != IntPtr.Zero) SendMessage(btnOpen, BM_CLICK, IntPtr.Zero, IntPtr.Zero);

        return "SUCCESS: Committed path via RETURN key and Open button";
    }
}
'@

Add-Type -TypeDefinition $code -ErrorAction SilentlyContinue

$maxAttempts = $TimeoutSeconds * 4
$handled = $false

for ($i = 0; $i -lt $maxAttempts; $i++) {
    if ([Win32FileDialog]::FindFileDialog()) {
        $hwnd = [Win32FileDialog]::FoundDialogHwnd
        $title = [Win32FileDialog]::FoundDialogTitle
        Log "Detected File Dialog: HWND=$($hwnd.ToString('X8')) Title='$title'"
        $res = [Win32FileDialog]::HandleDialog($hwnd, $FilePath)
        Log $res
        if ($res -like "*SUCCESS*") {
            $handled = $true
            break
        }
    }
    Start-Sleep -Milliseconds 250
}

if (-not $handled) {
    Log "Timed out waiting for file dialog."
    exit 1
}
exit 0
