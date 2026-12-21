# GENZAI 安卓壳构建（P57-R6/R8）
#
# 用法（仓库根目录）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/android/build-apk.ps1 -Mode debug
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/android/build-apk.ps1 -Mode release -Notes "修了什么"
#
# 做什么：
#   · 版本号只认根目录 package.json：1.16.0 → versionCode 11600（major*10000 + minor*100 + patch）。
#   · release：确保 <数据根>/mobile/app/keystore.jks 与 keystore.pass 存在（不存在才生成；
#     绝不覆盖已有密钥，否则更新签名会断），写 signing.properties（都在数据目录、不进 git），
#     构建签名 APK → 复制成 <数据根>/mobile/app/genzai-<version>.apk → 写 version.json。
#   · debug：构建 debug APK，只复制到项目外证据目录 _work/P57/apk/，**不**写 version.json。
#   · 口令/密钥内容不打印、不进日志、不进回复。
#
# 前置：先跑 scripts/android/setup-android.ps1；本脚本会自己 dot-source env.ps1。
# 环境变量：GENZAI_DATA_HOME 可覆盖数据根（默认 <仓库>/data）。
param(
  [ValidateSet('debug', 'release')]
  [string]$Mode = 'release',
  [string]$Notes = '',
  # 中文说明从 UTF-8 文件读，避免 PowerShell 5.1 命令行把非 ASCII 参数按系统代码页转坏。
  [string]$NotesFile = ''
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$text) { Write-Host "==> $text" }
function Write-Note([string]$text) { Write-Host "    $text" }

# 只给当前用户读写：移除继承、删掉别人的显式 ACE、补回本人 FullControl。
# 不用 icacls /grant（静态门禁 R4 禁止），也不用 takeown。
function Protect-FileAcl([string]$path) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return }
  try {
    $acl = Get-Acl -Path $path
    $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $rules = @($acl.Access)
    $onlyOwner = ($rules.Count -gt 0) -and
      (@($rules | Where-Object { $_.IdentityReference.Value -ne $owner }).Count -eq 0) -and
      (@($rules | Where-Object { $_.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and $_.IdentityReference.Value -eq $owner }).Count -ge 1)
    if ($acl.AreAccessRulesProtected -and $onlyOwner) {
      Write-Note "权限已收紧：$path"
      return
    }
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in $rules) {
      if (-not $rule.IsInherited -and $rule.IdentityReference.Value -ne $owner) {
        [void]$acl.RemoveAccessRule($rule)
      }
    }
    $accessRule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $owner,
      [System.Security.AccessControl.FileSystemRights]::FullControl,
      [System.Security.AccessControl.AccessControlType]::Allow
    )
    $acl.SetAccessRule($accessRule)
    Set-Acl -Path $path -AclObject $acl
    Write-Note "已收紧权限：$path"
  } catch {
    Write-Note "权限收紧失败（不影响构建，但请手动确认只有你本人可读）：$path"
  }
}

$scriptDir = $PSScriptRoot
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir '..\..'))
$androidDir = Join-Path $repoRoot 'android'

try {
  Write-Step "GENZAI 安卓壳构建（$Mode）"

  # 中文说明优先从 UTF-8 文件读；命令行参数只建议用 ASCII。
  if (-not [string]::IsNullOrWhiteSpace($NotesFile)) {
    if (-not (Test-Path -LiteralPath $NotesFile -PathType Leaf)) { throw "找不到说明文件：$NotesFile" }
    $Notes = [System.IO.File]::ReadAllText($NotesFile, [System.Text.Encoding]::UTF8).Trim()
    if ($Notes.Length -gt 500) { $Notes = $Notes.Substring(0, 500) }
  }

  # 工具链（缺了会给出中文提示并退出）
  . (Join-Path $scriptDir 'env.ps1') -Quiet
  Write-Note "JAVA_HOME=$env:JAVA_HOME"
  Write-Note "ANDROID_HOME=$env:ANDROID_HOME"

  if (-not (Test-Path -LiteralPath $androidDir -PathType Container)) {
    throw "找不到 android/ 工程：$androidDir"
  }

  # 版本号：package.json 是唯一来源
  $packagePath = Join-Path $repoRoot 'package.json'
  $packageJson = Get-Content -LiteralPath $packagePath -Raw -Encoding UTF8 | ConvertFrom-Json
  $version = [string]$packageJson.version
  $versionParts = @($version.Split('.'))
  if ($versionParts.Count -ne 3) { throw "package.json 的 version 不是 x.y.z：$version" }
  try {
    $major = [int]$versionParts[0]
    $minor = [int]$versionParts[1]
    $patch = [int]$versionParts[2]
  } catch {
    throw "package.json 的 version 不是 x.y.z：$version"
  }
  if ($major -lt 0 -or $major -gt 9 -or $minor -lt 0 -or $minor -gt 99 -or $patch -lt 0 -or $patch -gt 99) {
    throw "versionCode 规则只支持 major 0–9 / minor 0–99 / patch 0–99：$version"
  }
  $versionCode = $major * 10000 + $minor * 100 + $patch
  Write-Note "版本：$version（versionCode $versionCode）"

  # 数据根与签名材料（release）
  $dataRoot = if (-not [string]::IsNullOrWhiteSpace($env:GENZAI_DATA_HOME)) {
    [System.IO.Path]::GetFullPath($env:GENZAI_DATA_HOME)
  } else {
    Join-Path $repoRoot 'data'
  }
  if (-not (Test-Path -LiteralPath $dataRoot -PathType Container)) {
    throw "数据根不存在：$dataRoot（可用 GENZAI_DATA_HOME 指定）"
  }
  $appDir = Join-Path $dataRoot 'mobile\app'
  New-Item -ItemType Directory -Force -Path $appDir | Out-Null

  $signingProps = ''
  if ($Mode -eq 'release') {
    $keystorePath = Join-Path $appDir 'keystore.jks'
    $passFile = Join-Path $appDir 'keystore.pass'
    $signingProps = Join-Path $appDir 'signing.properties'
    $keytool = Join-Path $env:JAVA_HOME 'bin\keytool.exe'

    # 口令从文件读（keytool 支持 :file，不会出现在命令行/进程列表）
    if (-not (Test-Path -LiteralPath $keystorePath -PathType Leaf)) {
      if (Test-Path -LiteralPath $passFile -PathType Leaf) {
        $storePass = ([System.IO.File]::ReadAllText($passFile)).Trim()
        if ($storePass.Length -lt 6) { throw "keystore.pass 里的口令太短，无法用于签名" }
      } else {
        $storePass = ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')).Substring(0, 40)
        [System.IO.File]::WriteAllText($passFile, $storePass, (New-Object System.Text.UTF8Encoding($false)))
        Protect-FileAcl $passFile
      }
      Write-Note "生成签名密钥（只写到数据目录；口令不打印）：$keystorePath"
      $previousEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $keytool -genkeypair -keystore $keystorePath -storetype PKCS12 -alias genzai `
          -keyalg RSA -keysize 4096 -validity 10000 `
          -dname "CN=GENZAI, O=GENZAI, C=CN" `
          -storepass:file $passFile -keypass:file $passFile 2>&1 | Out-Null
        $keytoolExit = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $previousEap
      }
      if ($keytoolExit -ne 0 -or -not (Test-Path -LiteralPath $keystorePath -PathType Leaf)) {
        throw "生成签名密钥失败（keytool 退出码 $keytoolExit）；检查 JDK 与数据目录权限"
      }
    } else {
      if (-not (Test-Path -LiteralPath $passFile -PathType Leaf)) {
        throw "有 keystore.jks 但没有 keystore.pass，无法签名。恢复口令文件，或换一套新密钥（会改变签名，旧版无法覆盖升级）。"
      }
      $storePass = ([System.IO.File]::ReadAllText($passFile)).Trim()
      Write-Note "复用已有签名密钥：$keystorePath"
    }

    # 签名参数文件只放数据目录；gradle 通过 -PgenzaiSigningProps 读它
    $propsText = @(
      "storeFile=$($keystorePath.Replace('\', '/'))",
      "storePassword=$storePass",
      "keyAlias=genzai",
      "keyPassword=$storePass"
    ) -join "`n"
    [System.IO.File]::WriteAllText($signingProps, $propsText + "`n", (New-Object System.Text.UTF8Encoding($false)))
    Protect-FileAcl $keystorePath
    Protect-FileAcl $passFile
    Protect-FileAcl $signingProps
  }

  # Gradle
  $gradleBat = Join-Path $env:GENZAI_GRADLE_DIR 'bin\gradle.bat'
  $task = if ($Mode -eq 'release') { 'assembleRelease' } else { 'assembleDebug' }
  $gradleArgs = @('-p', $androidDir, $task, '--console=plain')
  if ($Mode -eq 'release') { $gradleArgs += "-PgenzaiSigningProps=$signingProps" }
  Write-Note "Gradle：$task（第一次会下载 AGP/Kotlin 依赖，可能 5–15 分钟）"
  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $gradleBat @gradleArgs
    $gradleExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousEap
  }
  if ($gradleExit -ne 0) { throw "Gradle 构建失败（退出码 $gradleExit）；看上面的报错" }

  $apkName = if ($Mode -eq 'release') { 'app-release.apk' } else { 'app-debug.apk' }
  $apk = Join-Path $androidDir ("app\build\outputs\apk\$Mode\" + $apkName)
  if (-not (Test-Path -LiteralPath $apk -PathType Leaf)) { throw "构建结束但找不到 APK：$apk" }

  # 用 aapt2 核对包名/版本（防止 Gradle 缓存骗人）
  $aapt2 = Join-Path $env:ANDROID_HOME 'build-tools\35.0.0\aapt2.exe'
  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $badging = (& $aapt2 dump badging $apk 2>&1) -join "`n" } finally { $ErrorActionPreference = $previousEap }
  if ($badging -notmatch "package: name='ai\.genzai\.mobile'") { throw "APK 包名不是 ai.genzai.mobile" }
  $apkVersionCode = [regex]::Match($badging, "versionCode='(\d+)'").Groups[1].Value
  $apkVersionName = [regex]::Match($badging, "versionName='([^']+)'").Groups[1].Value
  if ([string]$apkVersionCode -ne [string]$versionCode) {
    throw "APK versionCode 不一致：期望 $versionCode，实际 $apkVersionCode"
  }
  if ([string]$apkVersionName -ne $version) {
    throw "APK versionName 不一致：期望 $version，实际 $apkVersionName"
  }
  Write-Note "APK 包名/版本核对通过：ai.genzai.mobile $apkVersionName（$apkVersionCode）"

  # release 额外验签（debug 用系统调试签名，不必打印）
  if ($Mode -eq 'release') {
    $apksigner = Join-Path $env:ANDROID_HOME 'build-tools\35.0.0\apksigner.bat'
    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $signOut = (& $apksigner verify --print-certs $apk 2>&1) -join "`n"
      $signExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $previousEap
    }
    if ($signExit -ne 0) { throw "APK 签名校验失败（apksigner 退出码 $signExit）" }
    $certLine = ([regex]::Match($signOut, 'certificate SHA-256 digest: ([0-9a-fA-F]+)')).Groups[1].Value
    if ($certLine) { Write-Note "签名证书 SHA-256：$certLine" }
  }

  # 产物
  $evidenceDir = Join-Path (Split-Path -Parent $repoRoot) '_work\P57\apk'
  New-Item -ItemType Directory -Force -Path $evidenceDir | Out-Null
  if ($Mode -eq 'release') {
    $dest = Join-Path $appDir "genzai-$version.apk"
  } else {
    $dest = Join-Path $evidenceDir "genzai-$version-debug.apk"
  }
  Copy-Item -LiteralPath $apk -Destination $dest -Force
  Copy-Item -LiteralPath $apk -Destination (Join-Path $evidenceDir (Split-Path -Leaf $dest)) -Force

  $size = (Get-Item -LiteralPath $dest).Length
  $sha = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash.ToLowerInvariant()

  $versionJsonPath = ''
  if ($Mode -eq 'release') {
    if ([string]::IsNullOrWhiteSpace($Notes)) { $Notes = "GENZAI $version 安卓壳（P57-R8）" }
    $versionJson = [ordered]@{
      version     = $version
      versionCode = $versionCode
      size        = $size
      sha256      = $sha
      notes       = $Notes
      at          = (Get-Date).ToString('o')
    } | ConvertTo-Json -Compress
    $versionJsonPath = Join-Path $appDir 'version.json'
    [System.IO.File]::WriteAllText($versionJsonPath, $versionJson, (New-Object System.Text.UTF8Encoding($false)))
  }

  Write-Step '完成'
  Write-Note "APK：$dest"
  Write-Note "证据副本：$(Join-Path $evidenceDir (Split-Path -Leaf $dest))"
  Write-Note "版本：$version（versionCode $versionCode）"
  Write-Note ("大小：{0:N2} MB（{1} 字节）" -f ($size / 1MB), $size)
  Write-Note "SHA-256：$sha"
  if ($versionJsonPath) { Write-Note "version.json：$versionJsonPath" }
  if ($Mode -eq 'debug') { Write-Note "debug 不写 version.json（不会被当成更新包发出去）" }
  exit 0
} catch {
  Write-Host ''
  Write-Host "❌ 安卓壳构建失败：$($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
