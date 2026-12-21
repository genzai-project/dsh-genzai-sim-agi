# install.ps1 —— GENZAI 半自动安装（Windows 10/11，PowerShell 5.1+）
#
# 它做什么：
#   1) 检查 Windows / PowerShell / Node.js / DSH profile（-Check 只做这一步就退出：
#      **不联网查 Release、不建目录、不下载、不解压**；-Check -FromFile 只读本地 zip 并核对哈希）；
#   2) 从 GitHub 的 releases/latest 找到 genzai-<版本>-win-x64.zip 与同名 .sha256；
#   3) 下载并逐字校验 SHA-256；
#   4) 解压到 %LOCALAPPDATA%\GENZAI\<版本>（-Dir 可换目录）；
#   5) 调包内 dist\installer\install.mjs --check，再调 install.mjs 完成注册。
#
# 它不做什么：不装 DSH / Node.js / SnowLuma / 微信；不请求管理员权限；不删任何目录；
# 不覆盖已有的 data\（包里本来就没有 data\，目标目录已存在时直接停下让你选别处）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Check
#   powershell -ExecutionPolicy Bypass -File install.ps1
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Dir "<你的盘符>:\GENZAI" -DshProfile desktop
#   powershell -ExecutionPolicy Bypass -File install.ps1 -DshDir "<盘符>:\Deepseek"   # DSH 装在自定义/绿色目录
#   powershell -ExecutionPolicy Bypass -File install.ps1 -FromFile .\genzai-2.0.0-win-x64.zip
#
# 退出码：0 成功（或 -Check 全过）/ 1 环境或安装失败 / 2 参数不对
#
# 写法约束（PS 5.1 兼容）：不用 ??/?./三目，Join-Path 只用两个参数，
# 联网一律 Invoke-WebRequest/-RestMethod -UseBasicParsing，TLS 固定 1.2。
[CmdletBinding()]
param(
  [switch]$Check,
  [string]$Dir = '',
  [string]$Repo = 'genzai-project/dsh-genzai-sim-agi',
  [string]$DshProfile = '',
  [string]$FromFile = '',
  [string]$DshDir = '',
  [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'
try {
  [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
} catch {
  Write-Host "  [!!] 无法把 TLS 设成 1.2：$($_.Exception.Message)" -ForegroundColor Yellow
}

# -DshDir：DSH 装在自定义/绿色目录时显式给安装根（例如 <盘符>:\Deepseek）。
# 归一成绝对路径后同时写进 $env:DSH_DIR，让 install.mjs / setup-dsh 用同一处。
if ($DshDir) {
  try { $DshDir = [System.IO.Path]::GetFullPath($DshDir) } catch { $DshDir = '' }
  if ($DshDir) { $env:DSH_DIR = $DshDir }
}

function Write-Step($number, $text) {
  Write-Host ''
  Write-Host "=== $number. $text ===" -ForegroundColor Cyan
}
function Write-Ok($text) { Write-Host "  [OK]   $text" -ForegroundColor Green }
function Write-Note($text) { Write-Host "  [..]   $text" -ForegroundColor Gray }
function Write-WarnLine($text) { Write-Host "  [!!]   $text" -ForegroundColor Yellow }
function Write-Next($text) { Write-Host "         下一步：$text" -ForegroundColor Yellow }
function Stop-Install($message, $nextStep, $code = 1) {
  Write-Host ''
  Write-Host "[安装没有完成] $message" -ForegroundColor Red
  if ($nextStep) { Write-Next $nextStep }
  exit $code
}

$script:DshPathsLoaded = $false
$script:DshPathsValue = $null

# 调共享解析器 scripts\lib\dsh-paths.ps1（与 install.mjs / resolve-node.cmd 同一套逻辑：
# DSH_DIR → DSH_INSTALL_DIR 等显式变量 → 祖先遍历 → 注册表卸载项 → 常见目录）。
# 只读一次并缓存；helper 不在（install.ps1 被单独下载）时返回 $null，脚本退回旧候选表。
function Get-DshPathsInfo {
  if ($script:DshPathsLoaded) { return $script:DshPathsValue }
  $script:DshPathsLoaded = $true
  $libFile = Join-Path $PSScriptRoot '..\..\scripts\lib\dsh-paths.ps1'
  $libPath = ''
  try { $libPath = [System.IO.Path]::GetFullPath($libFile) } catch { $libPath = '' }
  if (-not $libPath) { return $null }
  if (-not (Test-Path -LiteralPath $libPath -PathType Leaf)) { return $null }
  try {
    $raw = & $libPath -Field json 2>$null
    $line = @($raw) | Where-Object { $_ } | Select-Object -First 1
    if (-not $line) { return $null }
    $script:DshPathsValue = ($line | ConvertFrom-Json)
  } catch {
    $script:DshPathsValue = $null
  }
  return $script:DshPathsValue
}

function Resolve-NodeExe {
  $list = New-Object System.Collections.ArrayList
  if ($env:DSH_NODE) { [void]$list.Add($env:DSH_NODE) }
  # 自定义/绿色 DSH：node 在 <安装根>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe。
  # 显式变量、祖先遍历、注册表都由共享解析器算好，这里只取结果。
  $dshPaths = Get-DshPathsInfo
  if ($dshPaths -and $dshPaths.nodeExe) { [void]$list.Add([string]$dshPaths.nodeExe) }
  $dshHomeDir = $env:DSH_HOME
  if (-not $dshHomeDir) { $dshHomeDir = Join-Path $env:USERPROFILE '.dsh' }
  [void]$list.Add((Join-Path $dshHomeDir 'dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'))
  $programDirs = @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), (Join-Path $env:LOCALAPPDATA 'Programs'))
  foreach ($root in $programDirs) {
    if (-not $root) { continue }
    [void]$list.Add((Join-Path $root 'DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'))
  }
  foreach ($root in $programDirs) {
    if (-not $root) { continue }
    [void]$list.Add((Join-Path $root 'nodejs\node.exe'))
  }
  $onPath = Get-Command node -ErrorAction SilentlyContinue
  if ($onPath -and $onPath.Source) { [void]$list.Add($onPath.Source) }
  foreach ($candidate in $list) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
  }
  return ''
}

function Get-NodeVersion($nodeExe) {
  try {
    return (& $nodeExe -e "process.stdout.write(process.versions.node)" 2>$null)
  } catch {
    return ''
  }
}

function Test-NodeNewEnough($versionText) {
  if (-not $versionText) { return $false }
  $parts = $versionText.Trim().Split('.')
  if ($parts.Length -lt 2) { return $false }
  $major = 0
  $minor = 0
  [void][int]::TryParse($parts[0], [ref]$major)
  [void][int]::TryParse($parts[1], [ref]$minor)
  if ($major -gt 22) { return $true }
  if ($major -eq 22 -and $minor -ge 13) { return $true }
  return $false
}

function Get-DshHome {
  $dshHomeDir = $env:DSH_HOME
  if (-not $dshHomeDir) { $dshHomeDir = Join-Path $env:USERPROFILE '.dsh' }
  return $dshHomeDir
}

function Get-Profiles($dshHomeDir) {
  $profilesRoot = Join-Path $dshHomeDir 'profiles'
  if (-not (Test-Path -LiteralPath $profilesRoot)) { return @() }
  $found = @()
  foreach ($item in (Get-ChildItem -LiteralPath $profilesRoot -Directory -ErrorAction SilentlyContinue)) {
    if (Test-Path -LiteralPath (Join-Path $item.FullName 'package.json')) { $found += $item.Name }
  }
  return $found
}

function Get-ReleaseInfo {
  $headers = @{ 'User-Agent' = 'GENZAI-Installer'; 'Accept' = 'application/vnd.github+json' }
  $apiUrl = "https://api.github.com/repos/$Repo/releases/latest"
  try {
    $release = Invoke-RestMethod -Uri $apiUrl -Headers $headers -UseBasicParsing -TimeoutSec 30
  } catch {
    $status = 0
    try { $status = [int]$_.Exception.Response.StatusCode } catch { $status = 0 }
    if ($status -eq 404) {
      Stop-Install "官方仓库 $Repo 还没有正式 Release。" "等首个正式版发布后再装；手动安装见 docs/INSTALL.md。"
    }
    Stop-Install "连不上 GitHub 发布源（$($_.Exception.Message)）。" "检查网络/代理后重试；或用 -FromFile 指定已下载的 zip 离线安装。"
  }
  $zipAsset = $null
  $shaAsset = $null
  foreach ($asset in $release.assets) {
    if ($asset.name -match '^genzai-.*-win-x64\.zip$') { $zipAsset = $asset }
    if ($asset.name -match '^genzai-.*-win-x64\.zip\.sha256$') { $shaAsset = $asset }
  }
  if (-not $zipAsset) {
    Stop-Install "这个 Release（$($release.tag_name)）里没有 genzai-*-win-x64.zip。" "到 https://github.com/$Repo/releases 看该版本实际附件，或按 docs/INSTALL.md 手动安装。"
  }
  return @{
    Tag = [string]$release.tag_name
    Notes = [string]$release.body
    Zip = $zipAsset
    Sha = $shaAsset
  }
}

function Save-Asset($asset, $destinationDir) {
  $targetPath = Join-Path $destinationDir ([string]$asset.name)
  Write-Note "下载 $($asset.name)（$([math]::Round(([double]$asset.size) / 1MB, 1)) MB）"
  try {
    Invoke-WebRequest -Uri ([string]$asset.browser_download_url) -OutFile $targetPath -UseBasicParsing -TimeoutSec 600
  } catch {
    Stop-Install "下载失败：$($_.Exception.Message)" "已下载的部分保留在 $destinationDir；检查网络后重跑，或换 -Dir。"
  }
  return $targetPath
}

function Read-ZipPackage($zipPath) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    $names = @()
    foreach ($entry in $archive.Entries) {
      $name = $entry.FullName
      if ($name -like '..*' -or $name -like '/*' -or $name -like '?:*') {
        Stop-Install "安装包里有越界路径：$name" "不要使用来源不明的包；到 GitHub Release 重新下载。"
      }
      $names += $name
    }
    foreach ($required in @('package.json', 'dist/installer/install.mjs', 'plugins/dsh-genzai-sim-agi/package.json', 'src/bridge.js')) {
      if (-not ($names -contains $required)) {
        Stop-Install "这个 zip 不像完整的 GENZAI 发行包（缺 $required）。" "确认下载的是 genzai-*-win-x64.zip 本体，而不是 dist/ 或单个文件。"
      }
    }
    foreach ($name in $names) {
      if ($name -like 'data/*' -or $name -eq 'data/') {
        Stop-Install "安装包里出现了 data/（本不应随包）。" "到 GitHub Release 重新下载；不要解压来源不明的包。"
      }
    }
    $pkgEntry = $archive.GetEntry('package.json')
    $reader = New-Object System.IO.StreamReader($pkgEntry.Open(), [System.Text.Encoding]::UTF8)
    try { $packageJson = $reader.ReadToEnd() } finally { $reader.Dispose() }
    $package = $packageJson | ConvertFrom-Json
    return @{ Version = [string]$package.version; Name = [string]$package.name; Entries = $names.Count }
  } finally {
    $archive.Dispose()
  }
}

Write-Host '=============================================='
Write-Host '  GENZAI 一条命令安装（半自动）'
Write-Host '=============================================='
Write-Host "  仓库：$Repo"
if ($Check) { Write-Host '  模式：只检查环境（不联网下载、不写任何文件）' }

Write-Step 1 '检查 Windows / PowerShell'
$isWindowsNow = ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
if (-not $isWindowsNow) {
  Stop-Install '这个安装脚本只支持 Windows 10/11。' 'macOS/Linux 不在 2.0 支持范围内。'
}
Write-Ok "Windows $([System.Environment]::OSVersion.Version)"
Write-Ok "PowerShell $($PSVersionTable.PSVersion)"
if ($PSVersionTable.PSVersion.Major -lt 5) {
  Stop-Install 'PowerShell 版本太老（需要 5.1+）。' '装 PowerShell 5.1 / Windows 10 自带版本后重开窗口再运行。'
}

Write-Step 2 '检查 Node.js（系统 Node 或 DSH 自带运行时）'
if ($DshDir -and -not (Test-Path -LiteralPath $DshDir -PathType Container)) {
  Stop-Install "没找到 -DshDir 指定的 DSH 目录：$DshDir" '确认路径（含空格的路径请加引号）。它应该是 DSH 安装根（里面有 resources\runtime）；给包目录也认，脚本会自动向上找。'
}
$nodeExe = Resolve-NodeExe
if (-not $nodeExe) {
  Stop-Install '没找到 Node.js，也没找到 DSH 自带的运行时。' '装 Node.js 22.13+（https://nodejs.org/），或先装并打开一次 DSH Desktop 再重跑；DSH 装在自定义/绿色目录时加 -DshDir <DSH 安装根>（例如 -DshDir <盘符>:\Deepseek）或设 DSH_DIR 后重跑。'
}
$nodeVersion = Get-NodeVersion $nodeExe
if (-not (Test-NodeNewEnough $nodeVersion)) {
  Stop-Install "找到的 Node.js 是 v$nodeVersion，低于 22.13。" "升级 Node.js 到 22.13+，或只装 DSH Desktop 让脚本用自带运行时。"
}
Write-Ok "Node.js v$nodeVersion（$nodeExe）"

# 交给 install.mjs / setup-dsh 同一个 Node，并把 dsh CLI 目录临时加进 PATH：
# dsh.cmd 一般不在 PATH（DSH Desktop 只带 GUI），注册 bundle 时要用到它。
$env:DSH_NODE = $nodeExe
$dshPathsForSetup = Get-DshPathsInfo
if ($dshPathsForSetup -and $dshPathsForSetup.dshCmd) {
  $dshCliDir = ''
  try { $dshCliDir = [System.IO.Path]::GetDirectoryName([string]$dshPathsForSetup.dshCmd) } catch { $dshCliDir = '' }
  if ($dshCliDir) { $env:PATH = $dshCliDir + ';' + $env:PATH }
}

Write-Step 3 '检查 DSH'
$dshHomeDir = Get-DshHome
$profiles = @(Get-Profiles $dshHomeDir)
if ($profiles.Count -eq 0) {
  Stop-Install "没找到 DSH profile：$dshHomeDir\profiles" '先安装并成功打开一次 DeepSeek Harness（能看到主界面），再重跑本脚本。'
}
Write-Ok "DSH 数据目录：$dshHomeDir（profile：$($profiles -join '、')）"
if ($dshPathsForSetup -and $dshPathsForSetup.installRoot) {
  $dshVersionText = [string]$dshPathsForSetup.version
  if ($dshVersionText) {
    Write-Ok "DSH 安装目录：$($dshPathsForSetup.installRoot)（DSH $dshVersionText）"
  } else {
    Write-Ok "DSH 安装目录：$($dshPathsForSetup.installRoot)"
  }
  if (-not $dshPathsForSetup.dshCmd) {
    Write-WarnLine '这个 DSH 目录里没有 dsh.cmd：注册时只能走 PATH；缺它时首次安装会失败并回滚。'
  }
} elseif ($DshDir) {
  Write-WarnLine "-DshDir 指定的目录里没找到 DSH 运行时（resources\runtime\primary-runtime\dependencies\node\bin\node.exe 或 resources\runtime\cli\bin\dsh.cmd）。"
}
if ($DshProfile -and -not ($profiles -contains $DshProfile)) {
  Stop-Install "指定的 profile「$DshProfile」不存在。" "可用的 profile：$($profiles -join '、')；去掉 -DshProfile 让脚本自动判断。"
}

$baseDir = $Dir
if (-not $baseDir) { $baseDir = Join-Path $env:LOCALAPPDATA 'GENZAI' }
$baseFull = [System.IO.Path]::GetFullPath($baseDir)
if ($baseFull -like '*\Program Files*' -or $baseFull -like '*\Program Files (x86)*') {
  Stop-Install "目标目录在 Program Files 下：$baseFull" '换成不需要管理员权限的目录（例如 %LOCALAPPDATA%\GENZAI 或 <你的盘符>:\GENZAI）；本脚本不请求管理员。'
}
$downloadDir = Join-Path $baseFull 'downloads'
Write-Note "安装根目录：$baseFull"
Write-Note "下载缓存：$downloadDir（失败时保留，成功后可自行删除）"

# -Check 只验环境：做完 1–3 步就收工，不查 Release、不建目录、不下载。
# 带 -FromFile 的 -Check 额外读一下本地 zip（只读目录+校验哈希，不解压、不写任何文件）。
if ($Check -and -not $FromFile) {
  Write-Step 4 '只检查模式：到此为止'
  Write-Ok '环境可以安装（Windows / PowerShell / Node.js / DSH profile 都在）'
  Write-Note '只检查模式没有联网查询 Release、没有创建目录、没有下载、没有解压。'
  Write-Note "真安装会装到：$baseFull\<版本>（去 GitHub releases/latest 取包）"
  Write-Host ''
  Write-Host '  真安装：去掉 -Check 再运行。'
  Write-Host "  想连发布源一起查：先看 https://github.com/$($Repo)/releases/latest"
  exit 0
}

if ($Check -and $FromFile) {
  Write-Step 4 '只检查模式：核对离线包（只读，不解压）'
  if (-not (Test-Path -LiteralPath $FromFile -PathType Leaf)) {
    Stop-Install "没找到 -FromFile 指定的 zip：$FromFile" '检查路径（含空格的路径请加引号）后重跑。'
  }
  $probeZip = [System.IO.Path]::GetFullPath($FromFile)
  $probeSha = "$probeZip.sha256"
  $probePackage = Read-ZipPackage $probeZip
  Write-Ok "离线包：$probeZip（v$($probePackage.Version)，$($probePackage.Entries) 个条目）"
  if (Test-Path -LiteralPath $probeSha -PathType Leaf) {
    $probeExpected = ((Get-Content -LiteralPath $probeSha -TotalCount 1).Trim() -split '\s+')[0].ToLower()
    $probeActual = (Get-FileHash -LiteralPath $probeZip -Algorithm SHA256).Hash.ToLower()
    if ($probeExpected -ne $probeActual) {
      Stop-Install "离线包的 SHA-256 不一致（期望 $probeExpected，实际 $probeActual）。" '不要安装它；回 GitHub Release 重新下载并核对 .sha256。'
    }
    Write-Ok "SHA-256 一致：$probeActual"
  } else {
    Write-WarnLine '同目录没有 .sha256：只检查模式无法核对哈希（真安装时会用包内 install-manifest.json 逐文件校验）。'
  }
  Write-Ok "环境可以安装 v$($probePackage.Version)（目标目录：$baseFull\$($probePackage.Version)）"
  Write-Note '只检查模式没有解压、没有创建 downloads 目录、没有调用 install.mjs。'
  Write-Host ''
  Write-Host '  真安装：去掉 -Check 再运行。'
  exit 0
}

Write-Step 4 '取发布源里的最新正式版'
$zipPath = ''
$shaPath = ''
$version = ''
if ($FromFile) {
  if (-not (Test-Path -LiteralPath $FromFile -PathType Leaf)) {
    Stop-Install "没找到 -FromFile 指定的 zip：$FromFile" '检查路径（含空格的路径请加引号）后重跑。'
  }
  $zipPath = [System.IO.Path]::GetFullPath($FromFile)
  $candidateSha = "$zipPath.sha256"
  if (Test-Path -LiteralPath $candidateSha -PathType Leaf) { $shaPath = $candidateSha }
  $package = Read-ZipPackage $zipPath
  $version = $package.Version
  Write-Ok "离线包：$zipPath（v$version，$($package.Entries) 个条目）"
  if (-not $shaPath) {
    Write-WarnLine '同目录没有 .sha256：跳过下载校验（仍会用包内 install-manifest.json 逐文件校验）。'
    Write-Next '想让脚本先校验 SHA-256：把 Release 里的 genzai-*-win-x64.zip.sha256 一起下载到同一目录。'
  }
} else {
  $release = Get-ReleaseInfo
  Write-Ok "最新正式版：$($release.Tag)"
  if (-not (Test-Path -LiteralPath $downloadDir)) { [void](New-Item -ItemType Directory -Path $downloadDir -Force) }
  $zipPath = Save-Asset $release.Zip $downloadDir
  if ($release.Sha) {
    $shaPath = Save-Asset $release.Sha $downloadDir
  } else {
    Write-WarnLine '这个 Release 没带 .sha256 附件：跳过下载校验（仍会用包内 install-manifest.json 逐文件校验）。'
  }
  $package = Read-ZipPackage $zipPath
  $version = $package.Version
  Write-Ok "安装包：v$version，$($package.Entries) 个条目"
}

if ($shaPath) {
  Write-Step 5 '校验 SHA-256'
  $expectedLine = (Get-Content -LiteralPath $shaPath -TotalCount 1)
  if (-not $expectedLine) {
    Stop-Install "校验文件是空的：$shaPath" '重新下载 .sha256，或用 -FromFile 指定正确的包。'
  }
  $expected = ($expectedLine.Trim() -split '\s+')[0].ToLower()
  $actual = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
  if ($expected -ne $actual) {
    Stop-Install "SHA-256 不一致（期望 $expected，实际 $actual）。" "已下载的文件保留在 $zipPath；不要安装它，回 GitHub Release 重新下载并核对 .sha256。"
  }
  Write-Ok "SHA-256 一致：$actual"
} else {
  Write-Step 5 '校验 SHA-256（跳过：没有 .sha256 文件）'
}

if (-not $version) {
  Stop-Install '读不到安装包里的版本号。' '确认下载的是 genzai-*-win-x64.zip 本体。'
}
$targetDir = Join-Path $baseFull $version

Write-Step 6 "解压到 $targetDir"
if (Test-Path -LiteralPath $targetDir) {
  $existing = @(Get-ChildItem -LiteralPath $targetDir -Force -ErrorAction SilentlyContinue)
  if ($existing.Count -gt 0) {
    Stop-Install "目标目录已存在且不是空的：$targetDir" "换一个目录（-Dir），或先手动备份 data\ 再按 docs/INSTALL.md §8 更新；本脚本不会覆盖已有目录。"
  }
}
if (-not (Test-Path -LiteralPath $targetDir)) { [void](New-Item -ItemType Directory -Path $targetDir -Force) }
try {
  Expand-Archive -LiteralPath $zipPath -DestinationPath $targetDir -Force
} catch {
  Stop-Install "解压失败：$($_.Exception.Message)" "已下载的文件保留在 $zipPath；确认磁盘空间够、目录可写后重跑。"
}
if (-not (Test-Path -LiteralPath (Join-Path $targetDir 'package.json'))) {
  Stop-Install "解压后没有 package.json：$targetDir" "删掉这个空壳目录后重跑（脚本不删目录，避免误删）。"
}
Write-Ok "已解压到 $targetDir（没有覆盖任何 data\）"

Write-Step 7 '调用包内安装器 install.mjs'
$installerPath = Join-Path $targetDir 'dist\installer\install.mjs'
if (-not (Test-Path -LiteralPath $installerPath)) {
  Stop-Install "包里缺 dist\installer\install.mjs：$installerPath" '重新从 Release 下载完整 zip。'
}
$installerArgs = @()
if ($DshProfile) { $installerArgs += @('--profile', $DshProfile) }
if ($DshDir) { $installerArgs += @('--dsh-dir', $DshDir) }
& $nodeExe $installerPath --check @installerArgs
if ($LASTEXITCODE -ne 0) {
  Stop-Install "install.mjs --check 没通过（退出码 $LASTEXITCODE）。" "把上面的输出（打码本机路径）带到家长群或开 install_help issue；已解压的文件在 $targetDir。"
}
if ($SkipInstall) {
  Write-WarnLine '已指定 -SkipInstall：只做了 --check，没有注册到 DSH。'
  Write-Next "需要时手动运行：`"$nodeExe`" `"$installerPath`""
} else {
  & $nodeExe $installerPath @installerArgs
  if ($LASTEXITCODE -ne 0) {
    Stop-Install "install.mjs 没完成（退出码 $LASTEXITCODE）。" "看上面第一条 [!!] 的原因；依赖装不上时先修网络/npm 源，再重跑：`"$nodeExe`" `"$installerPath`"。"
  }
}

Write-Host ''
Write-Host '=============================================='
Write-Host '  完成'
Write-Host '=============================================='
Write-Host "  程序目录：$targetDir"
Write-Host "  下载缓存：$downloadDir（可自行删除）"
Write-Host ''
Write-Host '  下一步（必须做）：'
Write-Host '    1) 完全退出 DSH（不是最小化），再打开它。'
Write-Host '    2) 点左侧栏的 GENZAI。'
Write-Host '    3) 用哪个子系统就开哪个（QQ 还要先装 SnowLuma）。'
Write-Host ''
Write-Host '  数据不会丢：更新只换程序文件，data\ 里的角色/记忆/聊天不动。'
exit 0
