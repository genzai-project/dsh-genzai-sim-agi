# GENZAI 安卓构建环境（P57-R6）
#
# 用法（在仓库根目录，PowerShell）：
#   . scripts/android/env.ps1
#   gradle -p android assembleDebug        # 或者用 scripts/android/build-apk.ps1
#
# 只设置当前进程的环境变量，不写系统环境、不删任何东西。
# 位置与 setup-android.ps1 一致，可用环境变量覆盖：
#   GENZAI_TOOLS_ROOT / GENZAI_JDK_DIR / GENZAI_ANDROID_SDK / GENZAI_GRADLE_DIR
param(
  [switch]$Quiet
)

function Get-GenzaiPath([string]$value, [string]$fallback) {
  if ([string]::IsNullOrWhiteSpace($value)) { return $fallback }
  return [System.IO.Path]::GetFullPath($value)
}

$toolsRoot = Get-GenzaiPath $env:GENZAI_TOOLS_ROOT '<本机路径>'
$jdkDir = Get-GenzaiPath $env:GENZAI_JDK_DIR (Join-Path $toolsRoot 'jdk-17')
$sdkDir = Get-GenzaiPath $env:GENZAI_ANDROID_SDK (Join-Path $toolsRoot 'android-sdk')
$gradleDir = Get-GenzaiPath $env:GENZAI_GRADLE_DIR (Join-Path $toolsRoot 'gradle-8.9')

$missing = @()
if (-not (Test-Path -LiteralPath (Join-Path $jdkDir 'bin\java.exe') -PathType Leaf)) { $missing += "JDK：$jdkDir" }
if (-not (Test-Path -LiteralPath (Join-Path $sdkDir 'platform-tools\adb.exe') -PathType Leaf)) { $missing += "Android SDK：$sdkDir" }
if (-not (Test-Path -LiteralPath (Join-Path $gradleDir 'bin\gradle.bat') -PathType Leaf)) { $missing += "Gradle：$gradleDir" }
if ($missing.Count -gt 0) {
  throw ("安卓工具链不完整，先运行：pwsh -NoProfile -File scripts/android/setup-android.ps1`n缺少：" + ($missing -join '；'))
}

$env:JAVA_HOME = $jdkDir
$env:ANDROID_HOME = $sdkDir
$env:ANDROID_SDK_ROOT = $sdkDir
$env:GENZAI_GRADLE_DIR = $gradleDir

$pathParts = @(
  (Join-Path $jdkDir 'bin'),
  (Join-Path $sdkDir 'platform-tools'),
  (Join-Path $sdkDir 'build-tools\35.0.0'),
  (Join-Path $gradleDir 'bin')
)
$currentPath = [string]$env:PATH
foreach ($part in $pathParts) {
  if ($currentPath -notlike "*$part*") { $currentPath = $part + ';' + $currentPath }
}
$env:PATH = $currentPath

if (-not $Quiet) {
  Write-Host "JAVA_HOME=$env:JAVA_HOME"
  Write-Host "ANDROID_HOME=$env:ANDROID_HOME"
  Write-Host "GRADLE_HOME=$env:GENZAI_GRADLE_DIR"
}
