# dsh-paths.ps1 —— DSH 安装根的 PowerShell 解析器（install.ps1 / resolve-node.cmd 共用）
#
# 为什么：DSH 装在自定义目录（例如 <盘符>:\Deepseek）时，自带 node / pnpm / dsh CLI
# 都不在 PATH，旧候选表只认 DSH_NODE、~\.dsh 运行时缓存、Program Files 和 PATH，
# 一键安装在第一步就停。这里按「环境变量 → 向上遍历祖先 → 注册表 → 常见目录」找安装根，
# 再从安装根算出三个已知产物。
#
# 每个候选位置都**向上遍历所有祖先**：DSH_INSTALL_DIR 可能指向包目录
# （<root>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh）而不是安装根。
# 逻辑与 src/dsh-paths.js 对齐（那边给 install.mjs / setup-dsh.mjs / src/node-path.js 用）。
#
# 用法（输出永远只有一行；找不到输出空行，不写 stderr 噪音）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File dsh-paths.ps1 -Field node
#   $info = & .\scripts\lib\dsh-paths.ps1 -Field json | ConvertFrom-Json
#   . .\scripts\lib\dsh-paths.ps1 -Field ''   # 只取函数，不输出
#
# 约束（与 install.ps1 一致）：PS 5.1 兼容（不用 ?? / ?. / 三目，Join-Path 只传两个参数）；
# 不给自己起 $home / $profile / $pwd / $args 这类只读自动变量名；不删除、不改任何文件。
[CmdletBinding()]
param(
  [ValidateSet('node', 'pnpm', 'dsh', 'root', 'json', '')]
  [string]$Field = 'json'
)

$ErrorActionPreference = 'Continue'

# 安装根下三个已知产物的相对路径（改布局只改这三行）。
$script:DshNodeRel = 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$script:DshPnpmRel = 'resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
$script:DshCliRel = 'resources\runtime\cli\bin\dsh.cmd'
$script:DshRuntimeRel = 'resources\runtime\primary-runtime\runtime.json'
$script:DshSearchKey = 'DeepSeek Harness'

function Test-DshFile([string]$File) {
  if (-not $File) { return $false }
  return (Test-Path -LiteralPath $File -PathType Leaf)
}

function Get-DshNodePath([string]$Root) {
  if (-not $Root) { return '' }
  return (Join-Path $Root $script:DshNodeRel)
}

function Get-DshPnpmPath([string]$Root) {
  if (-not $Root) { return '' }
  return (Join-Path $Root $script:DshPnpmRel)
}

function Get-DshCliPath([string]$Root) {
  if (-not $Root) { return '' }
  return (Join-Path $Root $script:DshCliRel)
}

# 自己 + 所有祖先（绝对路径）；盘符根之后停止。路径不必存在。
function Get-DshAncestors([string]$StartDir) {
  $out = @()
  if (-not $StartDir) { return $out }
  $current = ''
  try { $current = [System.IO.Path]::GetFullPath($StartDir) } catch { return $out }
  for ($i = 0; $i -lt 24; $i++) {
    $out += $current
    $parent = ''
    try { $parent = [System.IO.Path]::GetDirectoryName($current) } catch { $parent = '' }
    if (-not $parent) { break }
    if ($parent -eq $current) { break }
    $current = $parent
  }
  return $out
}

# 从某个位置向上找第一个「像 DSH 安装根」的祖先（有 node.exe / pnpm.cjs / dsh.cmd 任一）。
function Find-DshRootFrom([string]$StartDir) {
  foreach ($ancestor in (Get-DshAncestors $StartDir)) {
    if ((Test-DshFile (Get-DshNodePath $ancestor)) -or (Test-DshFile (Get-DshPnpmPath $ancestor)) -or (Test-DshFile (Get-DshCliPath $ancestor))) {
      return $ancestor
    }
  }
  return ''
}

# 注册表卸载项：DisplayName = DeepSeek Harness 的 InstallLocation / DisplayIcon。
# 绿色/解压版没有卸载项，所以这一步排在环境变量之后；DSH_PATHS_NO_REGISTRY=1 可禁用（单测用）。
function Get-DshRegistryRoots {
  $out = @()
  if ($env:DSH_PATHS_NO_REGISTRY -eq '1') { return $out }
  $regExe = 'reg.exe'
  if ($env:SystemRoot) {
    $candidate = Join-Path $env:SystemRoot 'System32\reg.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $regExe = $candidate }
  }
  $keys = @(
    'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  )
  foreach ($regKey in $keys) {
    $lines = @()
    try { $lines = & $regExe query $regKey /s /f $script:DshSearchKey /d 2>$null } catch { $lines = @() }
    if (-not $lines) { continue }
    foreach ($line in @($lines)) {
      $text = [string]$line
      # InstallLocation 就是安装根；DisplayIcon 形如 <安装根>\DeepSeek Harness.exe,0，取目录。
      if ($text -match '^\s+InstallLocation\s+REG_\w+\s+(.+?)\s*$') {
        $out += $matches[1]
        continue
      }
      if ($text -match '^\s+DisplayIcon\s+REG_\w+\s+(.+?)\s*$') {
        $iconValue = ([string]$matches[1]).Trim().Trim('"')
        $iconValue = (($iconValue -split ',')[0]).Trim().Trim('"')
        if (-not $iconValue) { continue }
        if ($iconValue -match '\.(exe|ico|dll|png)$') {
          $iconDir = ''
          try { $iconDir = [System.IO.Path]::GetDirectoryName($iconValue) } catch { $iconDir = '' }
          if ($iconDir) { $out += $iconDir }
        } else {
          $out += $iconValue
        }
      }
    }
  }
  return $out
}

function Get-DshCommonRoots {
  $out = @()
  if ($env:ProgramFiles) { $out += (Join-Path $env:ProgramFiles 'DeepSeek Harness') }
  $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  if ($programFilesX86) { $out += (Join-Path $programFilesX86 'DeepSeek Harness') }
  if ($env:LOCALAPPDATA) { $out += (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness') }
  return $out
}

function Get-DshPathInfo {
  $info = @{
    installRoot = ''
    nodeExe = ''
    pnpmCjs = ''
    dshCmd = ''
    version = ''
    sources = @{ root = ''; node = ''; pnpm = ''; dsh = ''; version = '' }
  }

  # 候选安装位置（去重、保序）：DSH_DIR 最高，其次 DSH_INSTALL_DIR 等显式变量，最后常见目录。
  $candidateDirs = New-Object System.Collections.ArrayList
  $candidateSources = New-Object System.Collections.ArrayList
  $seenDirs = @{}
  $addCandidate = {
    param([string]$Value, [string]$Source)
    if (-not $Value) { return }
    $trimmed = ([string]$Value).Trim()
    if (-not $trimmed) { return }
    $absolute = ''
    try { $absolute = [System.IO.Path]::GetFullPath($trimmed) } catch { return }
    $key = $absolute.ToLowerInvariant()
    if ($seenDirs.ContainsKey($key)) { return }
    $seenDirs[$key] = $true
    [void]$candidateDirs.Add($absolute)
    [void]$candidateSources.Add($Source)
  }
  & $addCandidate $env:DSH_DIR 'env:DSH_DIR'
  & $addCandidate $env:DSH_INSTALL_DIR 'env:DSH_INSTALL_DIR'
  & $addCandidate $env:DSH_DESKTOP_DIR 'env:DSH_DESKTOP_DIR'
  & $addCandidate $env:DSH_ROOT 'env:DSH_ROOT'
  & $addCandidate $env:DSH_APP_PATH 'env:DSH_APP_PATH'
  foreach ($commonDir in (Get-DshCommonRoots)) { & $addCandidate $commonDir 'common-dir' }

  for ($index = 0; $index -lt $candidateDirs.Count; $index++) {
    $foundRoot = Find-DshRootFrom ([string]$candidateDirs[$index])
    if ($foundRoot) {
      $info.installRoot = $foundRoot
      $info.sources.root = [string]$candidateSources[$index]
      break
    }
  }
  if (-not $info.installRoot) {
    foreach ($registryDir in (Get-DshRegistryRoots)) {
      $foundRoot = Find-DshRootFrom $registryDir
      if ($foundRoot) {
        $info.installRoot = $foundRoot
        $info.sources.root = 'registry'
        break
      }
    }
  }

  $dshHomeDir = ''
  if ($env:DSH_HOME) { $dshHomeDir = $env:DSH_HOME }
  elseif ($env:USERPROFILE) { $dshHomeDir = Join-Path $env:USERPROFILE '.dsh' }

  # node：DSH_NODE → 安装根 → 旧运行时缓存。
  if ($env:DSH_NODE -and (Test-DshFile $env:DSH_NODE)) {
    $info.nodeExe = $env:DSH_NODE
    $info.sources.node = 'env:DSH_NODE'
  }
  if (-not $info.nodeExe -and $info.installRoot) {
    $nodeCandidate = Get-DshNodePath $info.installRoot
    if (Test-DshFile $nodeCandidate) {
      $info.nodeExe = $nodeCandidate
      $info.sources.node = $info.sources.root
    }
  }
  if (-not $info.nodeExe -and $dshHomeDir) {
    $cachedNode = Join-Path $dshHomeDir 'dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
    if (Test-DshFile $cachedNode) {
      $info.nodeExe = $cachedNode
      $info.sources.node = 'dsh-home-runtime-cache'
    }
  }

  # pnpm：安装根 → 旧运行时缓存（机器上没有 npm 时靠它装依赖）。
  if ($info.installRoot) {
    $pnpmCandidate = Get-DshPnpmPath $info.installRoot
    if (Test-DshFile $pnpmCandidate) {
      $info.pnpmCjs = $pnpmCandidate
      $info.sources.pnpm = $info.sources.root
    }
  }
  if (-not $info.pnpmCjs -and $dshHomeDir) {
    $cachedPnpm = Join-Path $dshHomeDir 'dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
    if (Test-DshFile $cachedPnpm) {
      $info.pnpmCjs = $cachedPnpm
      $info.sources.pnpm = 'dsh-home-runtime-cache'
    }
  }

  # dsh CLI（注册到 profile 时要用；它不在 PATH 里）。
  if ($info.installRoot) {
    $cliCandidate = Get-DshCliPath $info.installRoot
    if (Test-DshFile $cliCandidate) {
      $info.dshCmd = $cliCandidate
      $info.sources.dsh = $info.sources.root
    }
  }

  # 版本：runtime.json 的 desktopVersion；没有才看 <root>\version（只认 0.x，别把 Electron 版本当 DSH 版本）。
  if ($info.installRoot) {
    $runtimeFile = Join-Path $info.installRoot $script:DshRuntimeRel
    if (Test-DshFile $runtimeFile) {
      try {
        $parsedRuntime = Get-Content -LiteralPath $runtimeFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $desktopVersion = [string]$parsedRuntime.desktopVersion
        if ($desktopVersion) {
          $info.version = $desktopVersion.Trim()
          $info.sources.version = 'runtime.json'
        }
      } catch { }
    }
    if (-not $info.version) {
      $versionFile = Join-Path $info.installRoot 'version'
      if (Test-DshFile $versionFile) {
        try {
          $versionLine = [string](Get-Content -LiteralPath $versionFile -TotalCount 1)
          if ($versionLine) {
            $firstToken = $versionLine.Trim().Split(' ')[0]
            if ($firstToken -match '^0\.\d+\.\d+') {
              $info.version = $firstToken
              $info.sources.version = 'version'
            }
          }
        } catch { }
      }
    }
  }

  return $info
}

# 输出恰好一行：单字段值或压缩 JSON（找不到就是空行）。
function Write-DshPathResult($Info, [string]$Name) {
  switch ($Name) {
    'node' { $Info.nodeExe }
    'pnpm' { $Info.pnpmCjs }
    'dsh' { $Info.dshCmd }
    'root' { $Info.installRoot }
    'json' { ($Info | ConvertTo-Json -Depth 6 -Compress) }
    default { '' }
  }
}

# dot-source（. .\dsh-paths.ps1）时只取函数，不打印，免得污染调用方输出。
if ($MyInvocation.InvocationName -ne '.') {
  $DshPathInfo = Get-DshPathInfo
  Write-DshPathResult $DshPathInfo $Field
}