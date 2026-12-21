# GENZAI 安卓工具链安装（P57-R6）
#
# 目标：JDK 17（Temurin）+ Android cmdline-tools + platform-tools + platform 35 + build-tools 35.0.0
#       + Gradle 8.9（编译用）。
# 原则：只往 <本机路径> 下载/解压，**不删除任何东西**；可重复运行（已装好的直接跳过）。
# 位置可用环境变量覆盖（见下方「路径」），换机器时只改环境变量，不改脚本。
#
# 用法：
#   pwsh -NoProfile -File scripts/android/setup-android.ps1
#   pwsh -NoProfile -File scripts/android/setup-android.ps1 -SkipGradle
#   之后每次构建前： . scripts/android/env.ps1
#
# 路径（默认）：
#   <tools> = <本机路径>
#   JDK         <本机路径>
#   Android SDK <本机路径>   （ANDROID_HOME 指向这里）
#   Gradle      <本机路径>
#   下载缓存    <本机路径>
# 覆盖：$env:GENZAI_TOOLS_ROOT / GENZAI_JDK_DIR / GENZAI_ANDROID_SDK / GENZAI_GRADLE_DIR / GENZAI_DL_CACHE
#
# 幂等：JDK、cmdline-tools、Gradle 只要关键可执行文件在就跳过；SDK 包只要目录在就跳过。
# 失败：每一步都抛中文错误 + 退出码 1；已下载的文件保留，重跑会接着用。
param(
  [switch]$SkipGradle,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$text) { Write-Host "==> $text" }
function Write-Note([string]$text) { Write-Host "    $text" }

function Resolve-ToolPath([string]$value, [string]$fallback) {
  if ([string]::IsNullOrWhiteSpace($value)) { return $fallback }
  return [System.IO.Path]::GetFullPath($value)
}

function Test-ReadyFile([string]$file, [long]$minBytes) {
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $false }
  return ((Get-Item -LiteralPath $file).Length -ge $minBytes)
}

function Invoke-Download([string]$url, [string]$dest, [long]$minBytes) {
  if (Test-ReadyFile $dest $minBytes) {
    Write-Note "已存在，跳过下载：$dest"
    return
  }
  $partial = "$dest.partial"
  if (Test-Path -LiteralPath $partial -PathType Leaf) {
    Write-Note "发现上次未完成的下载，重新下载：$partial"
  }
  Write-Note "下载：$url"
  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & curl.exe --silent --show-error --location --fail --retry 3 --retry-delay 3 --connect-timeout 30 -o $partial $url
    $curlExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousEap
  }
  if ($curlExit -ne 0) {
    throw "下载失败（curl 退出码 $curlExit）：$url`n重跑本脚本会保留已下完的文件；网络恢复后再试。"
  }
  if (-not (Test-ReadyFile $partial $minBytes)) {
    throw "下载不完整：$partial（小于 $minBytes 字节），删掉该文件后重跑。"
  }
  Move-Item -LiteralPath $partial -Destination $dest
  $mb = [math]::Round((Get-Item -LiteralPath $dest).Length / 1MB, 0)
  Write-Note "已下载：$dest（${mb} MB）"
}

# 解压 zip（bsdtar 先上，失败退回 Expand-Archive；两种都不删除任何东西）。
function Expand-ZipInto([string]$zipFile, [string]$destDir) {
  New-Item -ItemType Directory -Force -Path $destDir | Out-Null
  Write-Note "解压到：$destDir"
  & tar.exe -xf $zipFile -C $destDir --strip-components=1
  if ($LASTEXITCODE -eq 0) { return }
  Write-Note "tar 解压失败（退出码 $LASTEXITCODE），改用 PowerShell 解压（较慢）"
  $stageDir = Join-Path $env:TEMP ('genzai-android-expand-' + [guid]::NewGuid().ToString('N'))
  if ($stageDir -notlike "$env:TEMP\genzai-*") { throw "临时目录越界：$stageDir" }
  Expand-Archive -LiteralPath $zipFile -DestinationPath $stageDir -Force
  $children = @(Get-ChildItem -LiteralPath $stageDir)
  $source = $stageDir
  if ($children.Count -eq 1 -and $children[0].PSIsContainer) { $source = $children[0].FullName }
  Copy-Item -Path (Join-Path $source '*') -Destination $destDir -Recurse -Force
  Write-Host "    临时解压目录保留未删（可手动清理）：$stageDir"
}

# 去清华镜像目录里找当前的 JDK 17 Windows x64 zip；找不到就返回官方 API 地址。
function Get-JdkDownloadUrl() {
  if (-not [string]::IsNullOrWhiteSpace($env:GENZAI_JDK_URL)) { return $env:GENZAI_JDK_URL }
  try {
    $listing = & curl.exe --silent --show-error --location --max-time 20 $jdkMirrorIndex 2>$null
    if ($LASTEXITCODE -eq 0) {
      $jdkMatches = [regex]::Matches(($listing -join "`n"), 'OpenJDK17U-jdk_x64_windows_hotspot_[0-9._]+\.zip')
      if ($jdkMatches.Count -gt 0) {
        $names = @($jdkMatches | ForEach-Object { $_.Value } | Sort-Object -Unique)
        $pick = $names[$names.Count - 1]
        try {
          $pick = $names | Sort-Object {
            $m = [regex]::Match($_, 'hotspot_([0-9.]+)_')
            if ($m.Success) { [version]$m.Groups[1].Value } else { [version]'0.0.0.0' }
          } | Select-Object -Last 1
        } catch {
          $pick = $names[0]
        }
        Write-Note "使用清华镜像：$pick"
        return ($jdkMirrorIndex + $pick)
      }
    }
  } catch {
    Write-Note "镜像目录读取失败，改用 Adoptium 官方地址"
  }
  return $jdkApiUrl
}

function Write-NativeVersion([string]$exe, [string[]]$arguments) {
  # PS 5.1 里 `2>&1` 会把原生 stderr 变成 ErrorRecord，配合 Stop 会误判失败；只在这一段放宽。
  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $exe @arguments 2>&1 | Select-Object -First 1 | ForEach-Object { Write-Note "$_" }
  } finally {
    $ErrorActionPreference = $previousEap
  }
}

function Invoke-SdkManager([string]$sdkManager, [string]$sdkRoot, [string[]]$arguments) {
  $answers = @()
  for ($i = 0; $i -lt 80; $i++) { $answers += 'y' }
  $logFile = Join-Path $dlRoot 'sdkmanager-last.log'
  Write-Note '正在调用 sdkmanager（可能要 1–3 分钟；完整输出写到上面这个日志）'
  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $answers | & $sdkManager "--sdk_root=$sdkRoot" @arguments 2>&1 | Tee-Object -FilePath $logFile | Out-Null
    $exitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousEap
  }
  if ($exitCode -ne 0) {
    Write-Host "    sdkmanager 输出最后 20 行（完整日志：$logFile）：" -ForegroundColor Yellow
    try { Get-Content -LiteralPath $logFile -Tail 20 | ForEach-Object { Write-Host "      $_" } } catch { }
  }
  return $exitCode
}

$toolsRoot = Resolve-ToolPath $env:GENZAI_TOOLS_ROOT '<本机路径>'
$jdkDir = Resolve-ToolPath $env:GENZAI_JDK_DIR (Join-Path $toolsRoot 'jdk-17')
$sdkRoot = Resolve-ToolPath $env:GENZAI_ANDROID_SDK (Join-Path $toolsRoot 'android-sdk')
$gradleDir = Resolve-ToolPath $env:GENZAI_GRADLE_DIR (Join-Path $toolsRoot 'gradle-8.9')
$dlRoot = Resolve-ToolPath $env:GENZAI_DL_CACHE (Join-Path $toolsRoot '_dl')

# 下载源：国内镜像优先（本机实测 GitHub=Adoptium 只有 ~10KB/s，清华镜像 ~5MB/s）；
# 都可用环境变量覆盖。镜像目录变了也不会崩：找不到就退回官方地址。
$jdkApiUrl = 'https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse'
$jdkMirrorIndex = 'https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/windows/'
$cmdlineUrl = 'https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip'
$gradleUrl = if ([string]::IsNullOrWhiteSpace($env:GENZAI_GRADLE_URL)) {
  'https://mirrors.cloud.tencent.com/gradle/gradle-8.9-bin.zip'
} else {
  $env:GENZAI_GRADLE_URL
}
$gradleFallbackUrl = 'https://services.gradle.org/distributions/gradle-8.9-bin.zip'

Write-Step 'GENZAI 安卓工具链安装'
Write-Note "tools=$toolsRoot"
Write-Note "jdk=$jdkDir"
Write-Note "sdk=$sdkRoot"
Write-Note "gradle=$gradleDir"
Write-Note "download=$dlRoot"

try {
  New-Item -ItemType Directory -Force -Path $toolsRoot, $dlRoot, $sdkRoot | Out-Null
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $jdkDir) | Out-Null

  # ── 1. JDK 17 ──────────────────────────────────────────────────────────
  Write-Step 'JDK 17（Temurin）'
  $javaExe = Join-Path $jdkDir 'bin\java.exe'
  if ((Test-Path -LiteralPath $javaExe -PathType Leaf) -and -not $Force) {
    Write-Note "已安装，跳过：$javaExe"
  } else {
    $jdkZip = Join-Path $dlRoot 'OpenJDK17U-jdk_x64_windows_hotspot.zip'
    $jdkUrl = Get-JdkDownloadUrl
    Invoke-Download $jdkUrl $jdkZip (150MB)
    Expand-ZipInto $jdkZip $jdkDir
    if (-not (Test-Path -LiteralPath $javaExe -PathType Leaf)) {
      throw "JDK 解压后找不到 $javaExe；检查压缩包结构是否变化（应为 jdk-17.x/bin/java.exe）。"
    }
  }
  $env:JAVA_HOME = $jdkDir
  $env:PATH = (Join-Path $jdkDir 'bin') + ';' + $env:PATH
  Write-NativeVersion $javaExe @('-version')

  # ── 2. Android cmdline-tools ───────────────────────────────────────────
  Write-Step 'Android cmdline-tools'
  $cmdlineDir = Join-Path $sdkRoot 'cmdline-tools\latest'
  $sdkManager = Join-Path $cmdlineDir 'bin\sdkmanager.bat'
  if ((Test-Path -LiteralPath $sdkManager -PathType Leaf) -and -not $Force) {
    Write-Note "已安装，跳过：$sdkManager"
  } else {
    $cmdlineZip = Join-Path $dlRoot 'commandlinetools-win-11076708_latest.zip'
    Invoke-Download $cmdlineUrl $cmdlineZip (100MB)
    Expand-ZipInto $cmdlineZip $cmdlineDir
    if (-not (Test-Path -LiteralPath $sdkManager -PathType Leaf)) {
      throw "cmdline-tools 解压后找不到 $sdkManager；检查压缩包结构是否为 cmdline-tools/bin/。"
    }
  }

  # ── 3. 许可 + SDK 包 ───────────────────────────────────────────────────
  Write-Step '接受 Android SDK 许可'
  $code = Invoke-SdkManager $sdkManager $sdkRoot @('--licenses')
  if ($code -ne 0) {
    Write-Note "sdkmanager --licenses 退出码 $code（通常仍会继续；包安装阶段会再校验）"
  }

  Write-Step 'SDK 包：platform-tools / platforms;android-35 / build-tools;35.0.0'
  $packages = @()
  $checkList = @(
    @{ Name = 'platform-tools'; Probe = 'platform-tools\adb.exe' },
    @{ Name = 'platforms;android-35'; Probe = 'platforms\android-35\android.jar' },
    @{ Name = 'build-tools;35.0.0'; Probe = 'build-tools\35.0.0\aapt2.exe' }
  )
  foreach ($item in $checkList) {
    $probePath = Join-Path $sdkRoot $item.Probe
    if ((Test-Path -LiteralPath $probePath -PathType Leaf) -and -not $Force) {
      Write-Note "已安装，跳过：$($item.Name)"
    } else {
      $packages += $item.Name
    }
  }
  if ($packages.Count -gt 0) {
    Write-Note "安装：$($packages -join ', ')"
    $code = Invoke-SdkManager $sdkManager $sdkRoot $packages
    if ($code -ne 0) {
      throw "sdkmanager 安装失败（退出码 $code）。常见原因：网络不通、磁盘满、许可未接受；重跑本脚本。"
    }
  }
  foreach ($item in $checkList) {
    $probePath = Join-Path $sdkRoot $item.Probe
    if (-not (Test-Path -LiteralPath $probePath -PathType Leaf)) {
      throw "SDK 包看起来没装好：缺少 $probePath。重跑本脚本，或运行 `"$sdkManager`" `"$($item.Name)`"。"
    }
  }
  $env:ANDROID_HOME = $sdkRoot
  $env:ANDROID_SDK_ROOT = $sdkRoot
  $env:PATH = (Join-Path $sdkRoot 'platform-tools') + ';' + $env:PATH
  Write-NativeVersion (Join-Path $sdkRoot 'platform-tools\adb.exe') @('version')
  $buildTools = @(Get-ChildItem -LiteralPath (Join-Path $sdkRoot 'build-tools') -Directory | Select-Object -ExpandProperty Name)
  Write-Note "build-tools：$($buildTools -join ', ')"

  # ── 4. Gradle 8.9 ──────────────────────────────────────────────────────
  if (-not $SkipGradle) {
    Write-Step 'Gradle 8.9'
    $gradleBat = Join-Path $gradleDir 'bin\gradle.bat'
    if ((Test-Path -LiteralPath $gradleBat -PathType Leaf) -and -not $Force) {
      Write-Note "已安装，跳过：$gradleBat"
    } else {
      $gradleZip = Join-Path $dlRoot 'gradle-8.9-bin.zip'
      try {
        Invoke-Download $gradleUrl $gradleZip (100MB)
      } catch {
        if ($gradleUrl -eq $gradleFallbackUrl) { throw }
        Write-Note "镜像下载失败，改用 gradle 官方地址：$gradleFallbackUrl"
        Invoke-Download $gradleFallbackUrl $gradleZip (100MB)
      }
      Expand-ZipInto $gradleZip $gradleDir
      if (-not (Test-Path -LiteralPath $gradleBat -PathType Leaf)) {
        throw "Gradle 解压后找不到 $gradleBat；检查压缩包结构是否为 gradle-8.9/bin/。"
      }
    }
  }

  Write-Step '完成'
  Write-Note "JDK 17      : $jdkDir"
  Write-Note "Android SDK : $sdkRoot"
  if (-not $SkipGradle) { Write-Note "Gradle      : $gradleDir" }
  Write-Note ''
  Write-Note '下一步（当前 PowerShell 会话执行一次）：'
  Write-Note '  . scripts/android/env.ps1'
  Write-Note '  pwsh -NoProfile -File scripts/android/build-apk.ps1 -Mode debug'
  exit 0
} catch {
  Write-Host ''
  Write-Host "❌ 安卓工具链安装失败：$($_.Exception.Message)" -ForegroundColor Red
  Write-Host '已下载/已解压的内容都保留；修好网络或磁盘后重跑本脚本即可。' -ForegroundColor Yellow
  exit 1
}
