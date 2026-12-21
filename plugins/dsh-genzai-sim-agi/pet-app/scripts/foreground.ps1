# P66-S4：前台窗口摘要（**只读**）。
#
# 只做一件事：把「前台窗口的标题 / 进程名 / pid / 矩形 / 是否全屏」以 JSON 打印出来。
# 不读窗口内容、不读键盘、不读剪贴板、不截图、不保存任何东西。
# 标题只截 80 字、进程名只截 40 字；调用方（Electron 主进程）不应把标题写日志/审计。
#
# 输出（stdout 只有一行 JSON）：
#   { ok:true, hwnd, title, process, pid, rect:{x,y,w,h}, monitor:{x,y,w,h}, fullscreen, at }
#   { ok:false, reason:'no-foreground'|'error', detail? }
#
# Add-Type 需要 1 秒左右；调用方超时 3 秒。Windows PowerShell 5.1。

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

  Add-Type -AssemblyName System.Windows.Forms
  Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class GenzaiForeground {
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@

  $windowHandle = [GenzaiForeground]::GetForegroundWindow()
  if ($windowHandle -eq [IntPtr]::Zero) {
    [ordered]@{ ok = $false; reason = 'no-foreground' } | ConvertTo-Json -Compress
    exit 0
  }

  $titleBuffer = New-Object System.Text.StringBuilder 512
  [void][GenzaiForeground]::GetWindowTextW($windowHandle, $titleBuffer, $titleBuffer.Capacity)
  $windowTitle = $titleBuffer.ToString()
  if ($windowTitle.Length -gt 80) { $windowTitle = $windowTitle.Substring(0, 80) }

  $windowRect = New-Object GenzaiForeground+RECT
  [void][GenzaiForeground]::GetWindowRect($windowHandle, [ref]$windowRect)

  $procId = [uint32]0
  [void][GenzaiForeground]::GetWindowThreadProcessId($windowHandle, [ref]$procId)
  $processName = ''
  if ($procId -gt 0) {
    try {
      $processInfo = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if ($processInfo) { $processName = [string]$processInfo.ProcessName }
    } catch { $processName = '' }
  }
  if ($processName.Length -gt 40) { $processName = $processName.Substring(0, 40) }

  $visible = [bool][GenzaiForeground]::IsWindowVisible($windowHandle)
  $monitor = [System.Windows.Forms.Screen]::FromHandle($windowHandle)
  $monitorBounds = $null
  if ($monitor) { $monitorBounds = $monitor.Bounds }

  $fullscreen = $false
  if ($visible -and $monitorBounds) {
    $tolerance = 2
    $fullscreen = ($windowRect.Left -le ($monitorBounds.X + $tolerance)) -and
      ($windowRect.Top -le ($monitorBounds.Y + $tolerance)) -and
      ($windowRect.Right -ge ($monitorBounds.X + $monitorBounds.Width - $tolerance)) -and
      ($windowRect.Bottom -ge ($monitorBounds.Y + $monitorBounds.Height - $tolerance))
  }

  $result = [ordered]@{
    ok = $true
    hwnd = [int64]$windowHandle
    title = $windowTitle
    process = $processName
    pid = [int]$procId
    rect = [ordered]@{
      x = $windowRect.Left
      y = $windowRect.Top
      w = $windowRect.Right - $windowRect.Left
      h = $windowRect.Bottom - $windowRect.Top
    }
    monitor = if ($monitorBounds) {
      [ordered]@{ x = $monitorBounds.X; y = $monitorBounds.Y; w = $monitorBounds.Width; h = $monitorBounds.Height }
    } else { $null }
    fullscreen = [bool]$fullscreen
    at = [DateTime]::UtcNow.ToString('o')
  }
  $result | ConvertTo-Json -Depth 4 -Compress
  exit 0
} catch {
  $detail = [string]$_.Exception.Message
  if ($detail.Length -gt 120) { $detail = $detail.Substring(0, 120) }
  [ordered]@{ ok = $false; reason = 'error'; detail = $detail } | ConvertTo-Json -Compress
  exit 0
}
