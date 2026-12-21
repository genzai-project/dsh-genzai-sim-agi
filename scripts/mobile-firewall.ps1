# GENZAI 手机网关防火墙（只加端口 3199 入站规则）
#
# 用法（管理员 PowerShell）：
#   powershell -ExecutionPolicy Bypass -File scripts/mobile-firewall.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/mobile-firewall.ps1 -Port 3199
#   powershell -ExecutionPolicy Bypass -File scripts/mobile-firewall.ps1 -Remove
#
# 纪律：
#   - 只建/删本脚本自己命名的规则；不碰其它防火墙规则。
#   - 只放行 TCP、本机私有网络、LocalSubnet；不开放公网。
#   - 不加 format/takeown/icacls；不递归删除任何目录。
# pwsh-safety：无自动变量赋值、无递归删除、无 -LiteralPath 需求。
param(
  [int]$Port = 3199,
  [switch]$Remove,
  [switch]$WhatIfOnly
)

$ErrorActionPreference = 'Stop'
$ruleName = "GENZAI Mobile Gateway ($Port/TCP)"

if ($Port -lt 1 -or $Port -gt 65535) {
  throw "端口不合法：$Port（1–65535）"
}

$isAdmin = $false
try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch {
  $isAdmin = $false
}
if (-not $isAdmin) {
  Write-Host '需要管理员权限：请右键 PowerShell「以管理员身份运行」后重试。' -ForegroundColor Yellow
  exit 1
}

if ($Remove) {
  $existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
  if (-not $existing) {
    Write-Host "没有找到规则「$ruleName」，无需删除。"
    exit 0
  }
  if ($WhatIfOnly) {
    Write-Host "将删除规则「$ruleName」（-WhatIfOnly，未改）。"
    exit 0
  }
  Remove-NetFirewallRule -DisplayName $ruleName
  Write-Host "已删除规则「$ruleName」。"
  exit 0
}

$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "规则已存在：「$ruleName」。如需重建，先运行 -Remove。"
  exit 0
}

$params = @{
  DisplayName = $ruleName
  Direction = 'Inbound'
  Action = 'Allow'
  Protocol = 'TCP'
  LocalPort = $Port
  Profile = 'Private'
  RemoteAddress = 'LocalSubnet'
  Description = 'GENZAI mobile PWA (LAN only). Remove with scripts/mobile-firewall.ps1 -Remove.'
}
if ($WhatIfOnly) {
  Write-Host "将创建入站规则「$ruleName」：TCP $Port，Private，LocalSubnet（-WhatIfOnly，未改）。"
  exit 0
}
New-NetFirewallRule @params | Out-Null
Write-Host "已创建入站规则「$ruleName」：TCP $Port，Private，LocalSubnet。"
Write-Host '提示：只在同一 Wi-Fi/局域网内可用；不要把这个端口转发到公网。'
