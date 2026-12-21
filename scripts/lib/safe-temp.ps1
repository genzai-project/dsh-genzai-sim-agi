# scripts/lib/safe-temp.ps1 — PowerShell 临时目录的唯一安全入口（AGENTS §1.1 的可执行版）。
#
# 背景（2026-12-04 00:03 事故）：一条测速脚本把**只读自动变量** $home 当自己的变量用：
#     $home = Join-Path $base 'p49-watchhd-<guid>'   # 赋值静默失败，$home 仍是 %USERPROFILE%
#     Remove-Item -Recurse -Force $home              # 于是删掉了整个用户目录
# 语法没错、没有测试、也没有交互确认，所以只有「把正确写法做成唯一写法」能防住下一次。
# 本文件提供两个函数，调用方只写三行：
#
#     . (Join-Path $PSScriptRoot 'lib\safe-temp.ps1')
#     $tmpDir = New-GenzaiTempDir 'watchhd'
#     try { ... } finally { Remove-GenzaiTempDir $tmpDir }
#
# 规矩（scripts/test-pwsh-safety.mjs 会静态检查，违反即门禁红）：
#   1. 只从 [System.IO.Path]::GetTempPath()（= $env:TEMP/TMP）派生，名字前缀固定 genzai-；
#   2. 建完立刻断言前缀，越界就 throw（不靠调用方自觉）；
#   3. 删除前打印「将删除：…」，只用 -LiteralPath（-Path 会做通配符展开）；
#   4. 拒绝删除临时目录根、用户主目录、DSH 数据根；不碰用户数据。
#
# 注意：本文件是「工具与规范」，P50-R2 只提供它，**不改造现有脚本**去引用；
# 新写的脚本应当用它，而不是自己拼 genzai-* 路径。

function New-GenzaiTempDir {
    [CmdletBinding()]
    param(
        # 只用来让目录名可读（例如 watchhd）；非字母数字会被替换成 '-'。
        [string]$Label = 'work'
    )

    $tempRoot = [System.IO.Path]::GetTempPath()
    $safeLabel = ($Label -replace '[^A-Za-z0-9_-]', '-')
    $dir = Join-Path $tempRoot ('genzai-' + $safeLabel + '-' + [guid]::NewGuid().ToString('N'))
    if ($dir -notlike (Join-Path $tempRoot 'genzai-*')) { throw "临时目录越界（不在 genzai-* 下）：$dir" }
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    return $dir
}

function Remove-GenzaiTempDir {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        # 批量清理时可以不打印（默认打印；AGENTS §1.1 要求删除前先说出来）。
        [switch]$Quiet
    )

    if ([string]::IsNullOrWhiteSpace($Path)) { throw '拒绝删除空路径' }

    $tempRoot = [System.IO.Path]::GetTempPath()
    if ($Path -notlike (Join-Path $tempRoot 'genzai-*')) { throw "拒绝删除非 genzai-* 临时目录：$Path" }
    if (-not [System.IO.Path]::IsPathRooted($Path)) { throw "拒绝删除非绝对路径：$Path" }
    $rootTrim = $tempRoot.TrimEnd([char]'\', [char]'/')
    $pathTrim = $Path.TrimEnd([char]'\', [char]'/')
    if ($pathTrim -eq $rootTrim) { throw "拒绝删除临时目录根：$Path" }

    $userHome = [Environment]::GetFolderPath('UserProfile')
    $dshRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $userHome '.dsh' }
    if ($Path -eq $userHome) { throw "拒绝删除用户主目录：$Path" }
    if ($Path -eq $dshRoot) { throw "拒绝删除 DSH 数据根：$Path" }

    if (-not (Test-Path -LiteralPath $Path)) { return }
    if (-not $Quiet) { Write-Host "将删除：$Path" }
    Remove-Item -LiteralPath $Path -Recurse -Force
}
