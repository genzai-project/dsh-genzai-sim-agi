// P57-R6/R7/R8：安卓壳静态门禁（只读，不构建、不联网、不装手机）。
//
// 证明什么：
//   · 工程/包名/版本规则（versionName 只认 package.json，versionCode = major*10000+minor*100+patch）。
//   · Manifest 权限最小集（INTERNET / USE_BIOMETRIC / REQUEST_INSTALL_PACKAGES + P72-S8 悬浮 4 项），
//     没有存储/相机/定位/通讯录/无障碍/开机自启；
//     只有 Launcher Activity 导出；备份关闭；FileProvider 只出 cache/updates。
//   · WebView 安全设置（JS/DOM storage 开；file/content access 关；缩放关；混合内容禁；没有 JS 接口）。
//   · 导航白名单：页面/子资源/下载都只放行配置的 host:port，外部链接拦下，不从壳里开浏览器。
//   · 指纹锁：androidx.biometric + BiometricPrompt（STRONG|DEVICE_CREDENTIAL），无 GMS 依赖；
//     冷启动/后台 >2 分钟校验；无生物识别退设备密码；都没有时明确提示 + 仅本次进入；开关存本机。
//   · 自更新：网关两条只读端点（未配对可取、白名单、限流、不泄露路径）+ App 下载后 SHA-256 校验 +
//     FileProvider/ACTION_VIEW 安装 + REQUEST_INSTALL_PACKAGES 仅此用途。
//   · 签名材料与 APK 不进 git；构建脚本用 Set-Acl 收紧权限、口令不打印。
//   · 如果本机 data/mobile/app 已有版本清单/APK，则核对大小、SHA-256；装了 aapt2 时再核对包名/版本号。
//
// 不证明什么：真机安装/华为小米 ROM 行为、生物识别实际弹窗、签名对旧版的覆盖升级（R18 真机验收）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { passed += 1; return; }
  failed += 1;
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
};
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const read = (rel) => {
  const full = path.join(ROOT, rel);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
};
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const countOf = (text, regex) => (String(text).match(regex) ?? []).length;

// ── 1. 工程文件 ─────────────────────────────────────────────────────────
const projectFiles = [
  'android/settings.gradle.kts',
  'android/build.gradle.kts',
  'android/gradle.properties',
  'android/app/build.gradle.kts',
  'android/app/src/main/AndroidManifest.xml',
  'android/app/src/main/java/ai/genzai/mobile/MainActivity.kt',
  'android/app/src/main/java/ai/genzai/mobile/SettingsActivity.kt',
  'android/app/src/main/java/ai/genzai/mobile/ShellPrefs.kt',
  'android/app/src/main/java/ai/genzai/mobile/AppLock.kt',
  'android/app/src/main/java/ai/genzai/mobile/GatewayPolicy.kt',
  'android/app/src/main/java/ai/genzai/mobile/UpdateClient.kt',
  'android/app/src/main/java/ai/genzai/mobile/PetOverlayService.kt',
  'android/app/src/main/java/ai/genzai/mobile/PetOverlayBridge.kt',
  'android/app/src/main/java/ai/genzai/mobile/PetOverlayStore.kt',
  'android/app/src/main/java/ai/genzai/mobile/PetOverlayAssets.kt',
  'android/app/src/main/java/ai/genzai/mobile/OverlayMenuModel.kt',
  'plugins/dsh-genzai-sim-agi/mobile/pet-native-cache-sync.js',
  'android/app/src/main/java/ai/genzai/mobile/OverlayRootLayout.kt',
  'android/app/src/main/java/ai/genzai/mobile/OverlayGeometry.kt',
  'android/app/src/main/assets/overlay/index.html',
  'android/app/src/main/assets/overlay/overlay.js',
  'android/app/src/main/assets/overlay/overlay-core.js',
  'android/app/src/main/assets/overlay/overlay.css',
  'android/app/src/main/res/layout/activity_main.xml',
  'android/app/src/main/res/layout/activity_settings.xml',
  'android/app/src/main/res/xml/network_security_config.xml',
  'android/app/src/main/res/xml/file_paths.xml',
  'scripts/android/setup-android.ps1',
  'scripts/android/env.ps1',
  'scripts/android/build-apk.ps1',
  'docs/ANDROID-APP.md',
];
for (const file of projectFiles) ok(exists(file), `文件存在：${file}`);

const settingsGradle = read('android/settings.gradle.kts');
const rootGradle = read('android/build.gradle.kts');
const appGradle = read('android/app/build.gradle.kts');
const manifest = read('android/app/src/main/AndroidManifest.xml');
const mainKt = read('android/app/src/main/java/ai/genzai/mobile/MainActivity.kt');
const settingsKt = read('android/app/src/main/java/ai/genzai/mobile/SettingsActivity.kt');
const prefsKt = read('android/app/src/main/java/ai/genzai/mobile/ShellPrefs.kt');
const lockKt = read('android/app/src/main/java/ai/genzai/mobile/AppLock.kt');
const policyKt = read('android/app/src/main/java/ai/genzai/mobile/GatewayPolicy.kt');
const updateKt = read('android/app/src/main/java/ai/genzai/mobile/UpdateClient.kt');
const gatewayJs = read('plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js');
const buildPs1 = read('scripts/android/build-apk.ps1');
const setupPs1 = read('scripts/android/setup-android.ps1');
const docs = read('docs/ANDROID-APP.md');

ok(/include\(":app"\)/.test(settingsGradle), 'settings.gradle.kts 包含 :app');
ok(/com\.android\.application/.test(rootGradle) && /org\.jetbrains\.kotlin\.android/.test(rootGradle), '根工程有 AGP 与 Kotlin 插件');
ok(/compileSdk\s*=\s*35/.test(appGradle), 'compileSdk = 35');
ok(/minSdk\s*=\s*26/.test(appGradle), 'minSdk = 26');
ok(/targetSdk\s*=\s*35/.test(appGradle), 'targetSdk = 35');
ok(/namespace\s*=\s*"ai\.genzai\.mobile"/.test(appGradle), 'namespace = ai.genzai.mobile');
ok(/applicationId\s*=\s*"ai\.genzai\.mobile"/.test(appGradle), 'applicationId = ai.genzai.mobile');
ok(/rootProject\.file\("\.\.\/package\.json"\)/.test(appGradle), 'versionName 从 package.json 读（不另抄一份）');
ok(/major\s*\*\s*10000\s*\+\s*minor\s*\*\s*100\s*\+\s*patch/.test(appGradle), 'versionCode = major*10000 + minor*100 + patch');
ok(/buildConfig\s*=\s*true/.test(appGradle), 'buildConfig 开启（壳里显示版本号）');
const packageJson = JSON.parse(read('package.json'));
const packageVersion = String(packageJson.version ?? '');
ok(/^\d+\.\d+\.\d+$/.test(packageVersion), `package.json 版本是 x.y.z（${packageVersion}）`);

// ── 2. Manifest 权限/导出/明文 ──────────────────────────────────────────
const permissions = [...manifest.matchAll(/<uses-permission\b[^>]*android:name="([^"]+)"/g)].map((m) => m[1]).sort();
const EXPECTED_PERMISSIONS = [
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_SPECIAL_USE',
  'android.permission.INTERNET',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.REQUEST_INSTALL_PACKAGES',
  'android.permission.SYSTEM_ALERT_WINDOW',
  'android.permission.USE_BIOMETRIC',
];
// P72-S8：有意新增 SYSTEM_ALERT_WINDOW / FOREGROUND_SERVICE / FOREGROUND_SERVICE_SPECIAL_USE / POST_NOTIFICATIONS
// （用户手动开关才用；详细契约/负例在 test-android-overlay.mjs）。其余多余权限仍一律禁止。
eq(JSON.stringify(permissions), JSON.stringify(EXPECTED_PERMISSIONS), '权限正好是 旧3 + 悬浮4项（SYSTEM_ALERT_WINDOW/FOREGROUND_SERVICE/FOREGROUND_SERVICE_SPECIAL_USE/POST_NOTIFICATIONS）');
const FORBIDDEN = [
  'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE', 'MANAGE_EXTERNAL_STORAGE', 'CAMERA',
  'ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION', 'ACCESS_BACKGROUND_LOCATION', 'READ_CONTACTS',
  'READ_CALL_LOG', 'READ_SMS', 'RECORD_AUDIO', 'READ_PHONE_STATE', 'QUERY_ALL_PACKAGES',
  'REQUEST_IGNORE_BATTERY_OPTIMIZATIONS', 'RECEIVE_BOOT_COMPLETED', 'BIND_ACCESSIBILITY_SERVICE',
  'MEDIA_PROJECTION', 'WAKE_LOCK',
];
for (const name of FORBIDDEN) ok(!permissions.some((p) => p.includes(name)), `没有多余权限：${name}`);
ok(/android:allowBackup="false"/.test(manifest), 'allowBackup=false');
ok(/android:fullBackupContent="false"/.test(manifest), 'fullBackupContent=false');
ok(/android:usesCleartextTraffic="true"/.test(manifest), 'usesCleartextTraffic=true（只为网关）');
ok(/android:networkSecurityConfig="@xml\/network_security_config"/.test(manifest), '使用 network_security_config');

const activities = [...manifest.matchAll(/<activity\b([^>]*)>/g)].map((m) => ({
  name: (m[1].match(/android:name="([^"]+)"/) ?? [])[1] ?? '',
  exported: (m[1].match(/android:exported="([^"]+)"/) ?? [])[1] ?? '',
}));
ok(activities.length === 2, `Manifest 只有 2 个 Activity（实际 ${activities.length}）`);
const mainActivity = activities.find((a) => a.name === '.MainActivity');
const settingsActivity = activities.find((a) => a.name === '.SettingsActivity');
ok(mainActivity?.exported === 'true', 'MainActivity 导出（Launcher）');
ok(settingsActivity?.exported === 'false', 'SettingsActivity 不导出');
ok(/<action android:name="android\.intent\.action\.MAIN" \/>/.test(manifest), '有 MAIN action');
ok(/<category android:name="android\.intent\.category\.LAUNCHER" \/>/.test(manifest), '有 LAUNCHER category');
ok(!/<receiver\b/.test(manifest), '没有静态 Receiver（无开机/广播常驻）');
ok(countOf(manifest, /<service\b/g) === 1 && /android:name="\.PetOverlayService"[\s\S]*?android:exported="false"[\s\S]*?android:foregroundServiceType="specialUse"/.test(manifest),
  '唯一 Service = PetOverlayService（不导出 / foregroundServiceType=specialUse；P72-S8 用户开关才启，不自动重启）');
ok(/android:usesCleartextTraffic="true"/.test(manifest) && /allowBackup="false"/.test(manifest), '明文与备份边界都在 Manifest 里');
ok(/android:networkSecurityConfig="@xml\/network_security_config"/.test(manifest) && exists('android/app/src/main/res/xml/network_security_config.xml'), '网络安全配置存在');
const netCfg = read('android/app/src/main/res/xml/network_security_config.xml');
ok(/<base-config cleartextTrafficPermitted="true">/.test(netCfg), '明文只在 base-config（见文档：Android 不支持按任意 LAN IP 配例外）');
ok(/<certificates src="system" \/>/.test(netCfg) && !/<certificates src="user" \/>/.test(netCfg), '只信系统 CA，不信用户安装的 CA');
const provider = manifest.match(/<provider\b([\s\S]*?)>/);
ok(Boolean(provider), '声明了 FileProvider');
const providerAttrs = provider?.[1] ?? '';
ok(/android:authorities="\$\{applicationId\}\.fileprovider"/.test(providerAttrs), 'FileProvider authority = ${applicationId}.fileprovider');
ok(/android:exported="false"/.test(providerAttrs), 'FileProvider 不导出');
ok(/android:grantUriPermissions="true"/.test(providerAttrs), 'FileProvider 允许临时授权');
ok(/android:resource="@xml\/file_paths"/.test(manifest), 'FileProvider 指向 file_paths');
ok(/android:name="android\.support\.FILE_PROVIDER_PATHS"[\s\S]{0,120}android:resource="@xml\/file_paths"/.test(manifest), 'FileProvider meta-data 名称正确');
const filePaths = read('android/app/src/main/res/xml/file_paths.xml');
ok(/<cache-path name="updates" path="updates\/" \/>/.test(filePaths), 'FileProvider 只开放 cache/updates');
ok(!/<root-path|<external-path|<files-path/.test(filePaths), 'FileProvider 不开放根/外部/文件目录');
ok(/android.hardware.fingerprint/.test(manifest) && /android:required="false"/.test(manifest), '指纹硬件非必需');

// ── 3. WebView 安全设置 ─────────────────────────────────────────────────
ok(/settings\.javaScriptEnabled\s*=\s*true/.test(mainKt), 'WebView 开 JavaScript（页面需要）');
ok(/settings\.domStorageEnabled\s*=\s*true/.test(mainKt), 'WebView 开 DOM storage（PWA 设备钥匙）');
ok(/settings\.allowFileAccess\s*=\s*false/.test(mainKt), 'WebView 禁止 file:// 读取');
ok(/settings\.allowContentAccess\s*=\s*false/.test(mainKt), 'WebView 禁止 content:// 读取');
ok(/settings\.setSupportZoom\(false\)/.test(mainKt), 'WebView 关闭缩放');
ok(/settings\.builtInZoomControls\s*=\s*false/.test(mainKt), 'WebView 关闭内置缩放控件');
ok(/settings\.mixedContentMode\s*=\s*WebSettings\.MIXED_CONTENT_NEVER_ALLOW/.test(mainKt), 'WebView 禁止混合内容');
ok(/addJavascriptInterface\(SaveBridge\(\), "GenzaiShell"\)/.test(mainKt), '向网页暴露 GenzaiShell 保存桥');
// P72-S8：主 WebView 另注入一个窄桥 GenzaiPetBridge（只读状态/开关/偏好/公开清单同步；契约与负例在 test-android-overlay.mjs）。
ok(/addJavascriptInterface\(petBridge, "GenzaiPetBridge"\)/.test(mainKt), '向网页暴露 GenzaiPetBridge 悬浮桥');
eq(countOf(mainKt, /addJavascriptInterface\(/g), 2, '主 WebView 恰好注入 2 个桥（GenzaiShell + GenzaiPetBridge）');
ok(/class SaveBridge[\s\S]*?fun saveBegin\(/.test(mainKt) && !/SaveBridge[\s\S]{0,4000}fun getStatus/.test(mainKt), '保存桥与悬浮桥职责分离');
for (const needle of ['fun saveBegin(', 'fun saveChunk(', 'fun saveEnd(', 'fun saveAbort(', '@JavascriptInterface']) {
  ok(mainKt.includes(needle), `保存桥有 ${needle}`);
}
ok(/GatewayPolicy\.isGateway\(webView\.url \?: "", prefs\.baseUrl\)/.test(mainKt), '保存桥校验来源是配置的网关页面');
ok(/name\.contains\('\/'\) \|\| name\.contains\('\\\\'\)/.test(mainKt) && /name\.length > 120/.test(mainKt), '保存桥文件名无分隔符且 ≤120');
ok(/saveMimeAllow = setOf\(/.test(mainKt) && /"audio\/mpeg"/.test(mainKt), '保存桥 mime 白名单（含音频）');
ok(/saveMaxBytes = 32L \* 1024 \* 1024/.test(mainKt), '保存桥总大小 ≤32MB');
ok(/Base64\.decode/.test(mainKt) && mainKt.includes('saveJson(false, "BASE64"'), 'base64 解码失败即失败');
// P65-R17：保存桥首版把 String(name ?: "") 当成构造器，Kotlin 编译期直接失败（静态 grep 抓不到）。
// 这里钉住「不用 String(<String?>) 构造字符串」；真正兜底仍是 build-apk 的 Gradle 编译。
ok(!/String\(\s*(?:name|mime|base64)\s*\?:\s*""\s*\)/.test(mainKt),
  '保存桥不用 String(<String?>) 构造字符串（Kotlin 编译期会失败）');
ok(/MediaStore\.Downloads\.EXTERNAL_CONTENT_URI/.test(mainKt) && /RELATIVE_PATH, "Download\/GENZAI"/.test(mainKt), 'Android 10+ 写 MediaStore Downloads + RELATIVE_PATH');
ok(/Environment\.DIRECTORY_DOWNLOADS/.test(mainKt) && /getExternalFilesDir\(Environment\.DIRECTORY_DOWNLOADS\)/.test(mainKt), '26–28 旧外部目录（失败回落应用目录）');
ok(/saveJson\(false,/.test(mainKt) && /JSONObject\(\)\.put\("ok"/.test(mainKt), '桥返回 JSON（ok/code/message），不抛异常给页面');
ok(!/WRITE_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE/.test(mainKt + manifest), '保存桥没有加存储权限');
ok(!/loadUrl\(\s*"file:/.test(mainKt) && !/file:\/\//.test(mainKt), '壳不会加载 file://');
ok(!/setAllowUniversalAccessFromFileURLs\(true\)/.test(mainKt) && !/setAllowFileAccessFromFileURLs\(true\)/.test(mainKt), '没有打开 file:// 跨域读取');
ok(/setDownloadListener/.test(mainKt), '注册了下载处理');
ok(/onShowFileChooser/.test(mainKt), '实现了文件选择（相册选图）');

// ── 4. 导航白名单 / 返回键 / 下载 ───────────────────────────────────────
ok(/object GatewayPolicy/.test(policyKt), '有 GatewayPolicy 导航白名单');
ok(/fun isGateway/.test(policyKt) && /portOf\(target\)\s*==\s*portOf\(base\)/.test(policyKt), '白名单同时校验 host 与 port');
ok(/shouldOverrideUrlLoading/.test(mainKt), '拦截页面导航');
ok(/shouldInterceptRequest/.test(mainKt), '拦截子资源请求（不让网页偷连别的地址）');
ok(countOf(mainKt, /GatewayPolicy\.isGateway/g) >= 3, '导航/子资源/下载三处都过白名单', `实际 ${countOf(mainKt, /GatewayPolicy\.isGateway/g)} 处`);
ok(/toast\("只允许连接你配置的那台电脑/.test(mainKt), '外部链接被拦下并提示');
ok(!/Intent\.ACTION_VIEW/.test(mainKt), '导航不拉起外部浏览器（连不上就留在壳里）');
ok(/webView\.canGoBack\(\)/.test(mainKt) && /webView\.goBack\(\)/.test(mainKt), '返回键优先网页后退');
ok(/confirmExit\(\)/.test(mainKt) && /要退出 GENZAI 吗/.test(mainKt), '网页退到底再确认退出');
ok(/DownloadManager\.Request/.test(mainKt) && /Environment\.DIRECTORY_DOWNLOADS/.test(mainKt), '下载用系统 DownloadManager');
ok(!/READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE/.test(mainKt), '下载不申请存储权限');

// ── 5. 指纹锁 ───────────────────────────────────────────────────────────
ok(/androidx\.biometric:biometric:1\.1\.0/.test(appGradle), '依赖 androidx.biometric（不依赖 GMS）');
ok(!/com\.google\.android\.gms|play-services|firebase/.test(appGradle), '没有 Google Play 服务/推送依赖');
ok(/BiometricPrompt/.test(lockKt), '使用 BiometricPrompt');
ok(/BIOMETRIC_STRONG/.test(lockKt) && /DEVICE_CREDENTIAL/.test(lockKt), '允许强生物识别或设备凭据');
ok(/setAllowedAuthenticators\(authenticators\)/.test(lockKt), 'PromptInfo 使用允许的组合（30+ 含设备凭据，老系统退强生物识别）');
ok(/Build\.VERSION\.SDK_INT\s*>=\s*Build\.VERSION_CODES\.R/.test(lockKt), '老系统不把 DEVICE_CREDENTIAL 硬塞给 BiometricPrompt');
ok(/KeyguardManager/.test(lockKt) && /createConfirmDeviceCredentialIntent/.test(lockKt), '没有生物识别时退到锁屏密码');
ok(/isDeviceSecure/.test(lockKt), '检查设备是否设置了锁屏');
ok(/MODE_PRIVATE/.test(prefsKt) && /KEY_LOCK\s*=\s*"lock_enabled"/.test(prefsKt), '锁开关存本机 SharedPreferences');
ok(/getBoolean\(KEY_LOCK,\s*true\)/.test(prefsKt), '锁默认开启');
ok(/prefs\.lockEnabled/.test(mainKt), '启动/回前台按本机开关决定是否锁');
ok(/RELOCK_AFTER_MS\s*=\s*2\s*\*\s*60\s*\*\s*1000L/.test(mainKt), '后台超过 2 分钟回来要重新验证');
ok(/onStop\(\)[\s\S]{0,400}lastStopAt\s*=\s*SystemClock\.elapsedRealtime\(\)/.test(mainKt), 'onStop 记录离开时刻');
ok(/onStart\(\)[\s\S]{0,500}awayMs\s*>\s*RELOCK_AFTER_MS/.test(mainKt), 'onStart 判断是否超过 2 分钟');
ok(/仅本次进入/.test(mainKt) && /skipLockButton/.test(mainKt), '没有任何系统锁时允许「仅本次进入」');
ok(/disableLockButton/.test(mainKt), '没有任何系统锁时可直接关锁');
const mainLayout = read('android/app/src/main/res/layout/activity_main.xml');
ok(/不读取、不保存任何指纹或面容数据/.test(mainLayout), '锁屏文案写明不读取/不保存生物数据');
ok(/用系统锁保护这个壳/.test(read('android/app/src/main/res/layout/activity_settings.xml')), '设置页有锁开关');
ok(/清除网页缓存/.test(read('android/app/src/main/res/layout/activity_settings.xml')), '设置页可清缓存');
ok(/检查更新/.test(read('android/app/src/main/res/layout/activity_settings.xml')), '设置页可检查更新');
ok(/R\.id\.settingsButton/.test(mainKt) && /SettingsActivity::class\.java/.test(mainKt), '壳内有设置入口');
ok(/requestAuth\("关闭壳的锁"/.test(settingsKt), '关锁前要系统验证');
ok(/adjustingLockSwitch/.test(settingsKt), '关锁开关防递归（改回状态不触发第二次验证）');

// ── 6. 网关自更新端点 ───────────────────────────────────────────────────
ok(/pathname === '\/m\/api\/app\/version'/.test(gatewayJs), '网关有 GET /m/api/app/version');
ok(/pathname === '\/m\/api\/app\/download'/.test(gatewayJs), '网关有 GET /m/api/app/download');
ok(/APP_FILE_RE\s*=\s*\/\^genzai-\[0-9A-Za-z\]/.test(gatewayJs), '下载只认 genzai-<版本>.apk 白名单');
ok(/APP_PACKAGE_MIME\s*=\s*'application\/vnd\.android\.package-archive'/.test(gatewayJs), 'APK MIME 正确');
ok(/MAX_APP_BYTES\s*=\s*200\s*\*\s*1024\s*\*\s*1024/.test(gatewayJs), 'APK 大小上限 200MB');
ok(/appVersionLimit\s*=\s*createRateLimiter/.test(gatewayJs) && /appDownloadLimit\s*=\s*createRateLimiter/.test(gatewayJs), '两个端点都限流');
ok(/readAppVersion\(\)/.test(gatewayJs) && /versionCode/.test(gatewayJs) && /sha256/.test(gatewayJs), 'version.json 校验 versionCode/sha256');
ok(/const dir = appDir\(\)/.test(gatewayJs) && /isInside\(dir, file\)/.test(gatewayJs), '下载只走 app 目录 + 越界校验');
ok(!/sendJson\(res, 200, info\)/.test(gatewayJs), 'version 响应不回内部对象（不泄露路径）');
ok(/req\.method !== 'GET'/.test(gatewayJs), 'app 端点只允许 GET（下载额外 HEAD）');

// ── 7. App 自更新 ───────────────────────────────────────────────────────
ok(/m\/api\/app\/version/.test(updateKt), 'App 从网关取版本信息');
ok(/info\.versionCode\s*>\s*BuildConfig\.VERSION_CODE/.test(mainKt) || /info\.versionCode\s*>\s*BuildConfig\.VERSION_CODE/.test(settingsKt), '只在新 versionCode 更大时提示');
ok(/MessageDigest\.getInstance\("SHA-256"\)/.test(updateKt), '下载后算 SHA-256');
ok(/equals\(info\.sha256,\s*ignoreCase\s*=\s*true\)/.test(updateKt), 'SHA-256 与版本清单比对');
ok(/cacheDir,\s*"updates"/.test(updateKt), 'APK 下载到应用私有缓存');
ok(/FileProvider\.getUriForFile/.test(updateKt), '安装走 FileProvider');
ok(/application\/vnd\.android\.package-archive/.test(updateKt), '安装 ACTION_VIEW 用 APK MIME');
ok(/FLAG_GRANT_READ_URI_PERMISSION/.test(updateKt), '临时授予安装器读权限');
ok(/canRequestPackageInstalls/.test(updateKt), '检查「未知来源安装」开关');
ok(/Settings\.ACTION_MANAGE_UNKNOWN_APP_SOURCES/.test(updateKt), '可跳到「未知来源安装」设置');
ok(/baseUrl\.trimEnd\('\/'\)\}\/m\/api\/app\/download/.test(updateKt), '下载地址只从配置的电脑拼（不接受外部 URL）');
ok(/maybeCheckUpdate\(\)/.test(mainKt) && /onPageFinished/.test(mainKt), '启动加载完成后静默检查更新');
ok(/发现新版本/.test(mainKt), '有新版时给一句提示（不打断）');

// ── 8. 构建/签名/git 边界 ───────────────────────────────────────────────
const rootGitignore = read('.gitignore');
const androidGitignore = read('android/.gitignore');
for (const rule of ['android/.gradle/', 'android/app/build/', 'android/local.properties', '*.apk', '*.jks', '*.keystore']) {
  ok(rootGitignore.includes(rule), `根 .gitignore 覆盖 ${rule}`);
}
for (const rule of ['*.apk', '*.jks', '*.keystore', 'android/app/build/']) {
  ok(androidGitignore.includes(rule), `android/.gitignore 覆盖 ${rule}`);
}
ok(/\$Mode\s*=\s*'release'/.test(buildPs1) && /assembleRelease/.test(buildPs1), '构建脚本默认 release');
ok(/genzai-\$version\.apk/.test(buildPs1), 'release APK 复制成 <数据根>/mobile/app/genzai-<version>.apk');
ok(/version\.json/.test(buildPs1) && /sha256/.test(buildPs1) && /versionCode/.test(buildPs1), '构建写 version.json（version/versionCode/size/sha256/notes）');
ok(/keystore\.jks/.test(buildPs1) && /keystore\.pass/.test(buildPs1), '签名密钥在数据目录');
ok(/Set-Acl/.test(buildPs1) && !/^\s*icacls\b/m.test(buildPs1), '用 Set-Acl 收紧权限，不调用 icacls');
ok(!/Write-(?:Host|Note)[^\n]*\$storePass/.test(buildPs1), '口令不打印');
ok(/keystore\.pass/.test(buildPs1) && /keytool\.exe/.test(buildPs1) && /-storepass:file/.test(buildPs1), 'keytool 从文件读口令（不进命令行）');
ok(/^\uFEFF?/.test(setupPs1) && /setup-android\.ps1/.test(setupPs1), '安装脚本可重跑');
ok(/ANDROID_HOME/.test(read('scripts/android/env.ps1')) && /JAVA_HOME/.test(read('scripts/android/env.ps1')), 'env.ps1 导出 ANDROID_HOME/JAVA_HOME');

// 工程树里不该有签名/安装包
const forbiddenFiles = [];
const walk = (dir) => {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name === 'build' || entry.name === '.gradle' || entry.name === '.kotlin') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(?:jks|keystore|apk|aab)$/i.test(entry.name)) forbiddenFiles.push(path.relative(ROOT, full));
  }
};
walk(path.join(ROOT, 'android'));
eq(forbiddenFiles.length, 0, 'android/ 里没有 keystore/APK 文件（构建产物不进 git）', forbiddenFiles.join('、'));
const sourceTexts = [
  appGradle, mainKt, settingsKt, prefsKt, lockKt, policyKt, updateKt, buildPs1, setupPs1,
].join('\n');
ok(!/storePassword\s*=\s*"[^"$]{4,}"/.test(sourceTexts), '源码里没有写死的 storePassword');
ok(!/BEGIN (?:RSA )?PRIVATE KEY/.test(sourceTexts), '源码里没有私钥');

// ── 9. 文档 ─────────────────────────────────────────────────────────────
for (const keyword of ['安装', '更新', '卸载', '华为', '小米', '指纹', 'versionCode', 'keystore']) {
  ok(docs.includes(keyword), `docs/ANDROID-APP.md 写了「${keyword}」`);
}
ok(/data\/mobile\/app|数据目录/.test(docs), '文档说明 keystore 在数据目录（不写口令）');
ok(!/storePassword\s*=|keystore\.pass[^\n]{0,20}[0-9A-Za-z]{16,}/.test(docs), '文档不含口令');

// ── 10. 已构建 APK（可选；本机有才查） ──────────────────────────────────
const dataAppDir = path.join(ROOT, 'data', 'mobile', 'app');
let apkNote = '还没有 data/mobile/app（未构建 release）';
if (fs.existsSync(dataAppDir)) {
  const versionJsonPath = path.join(dataAppDir, 'version.json');
  ok(exists('data/mobile/app'), 'data/mobile/app 存在');
  if (fs.existsSync(versionJsonPath)) {
    let versionJson = null;
    try { versionJson = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8')); } catch { /* 下面断言 */ }
    ok(Boolean(versionJson), 'version.json 可解析');
    const version = String(versionJson?.version ?? '');
    ok(/^\d+\.\d+\.\d+$/.test(version), `version.json 版本格式（${version}）`);
    const parts = version.split('.').map((part) => Number(part));
    const expectedCode = parts[0] * 10000 + parts[1] * 100 + parts[2];
    eq(versionJson?.versionCode, expectedCode, 'version.json 的 versionCode 符合规则');
    ok(/^[0-9a-f]{64}$/.test(String(versionJson?.sha256 ?? '')), 'version.json sha256 是 64 位小写 hex');
    ok(Number(versionJson?.size) > 0, 'version.json size > 0');
    const apkPath = path.join(dataAppDir, `genzai-${version}.apk`);
    ok(fs.existsSync(apkPath), `version.json 指向的 APK 存在（genzai-${version}.apk）`);
    if (fs.existsSync(apkPath)) {
      const bytes = fs.readFileSync(apkPath);
      eq(bytes.length, Number(versionJson.size), 'APK 实际大小与 version.json 一致');
      eq(crypto.createHash('sha256').update(bytes).digest('hex'), String(versionJson.sha256), 'APK 实际 SHA-256 与 version.json 一致');
      const sdkCandidates = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, '<本机路径>'].filter(Boolean);
      let aapt2 = '';
      for (const sdk of sdkCandidates) {
        const buildTools = path.join(sdk, 'build-tools');
        if (!fs.existsSync(buildTools)) continue;
        for (const name of fs.readdirSync(buildTools)) {
          const candidate = path.join(buildTools, name, 'aapt2.exe');
          if (fs.existsSync(candidate)) { aapt2 = candidate; break; }
        }
        if (aapt2) break;
      }
      if (aapt2) {
        const result = spawnSync(aapt2, ['dump', 'badging', apkPath], { encoding: 'utf8', timeout: 20000 });
        const badging = `${result.stdout ?? ''}${result.stderr ?? ''}`;
        ok(/package: name='ai\.genzai\.mobile'/.test(badging), 'aapt2 读到包名 ai.genzai.mobile');
        ok(badging.includes(`versionCode='${expectedCode}'`), 'aapt2 读到 versionCode 与 version.json 一致');
        ok(badging.includes(`versionName='${version}'`), 'aapt2 读到 versionName 与 version.json 一致');
      } else {
        console.log('  · 跳过 aapt2 校验（没找到 ANDROID_HOME/build-tools）');
      }
      apkNote = `${path.relative(ROOT, apkPath)}（${(bytes.length / 1024 / 1024).toFixed(2)} MB）`;
    }
  } else {
    apkNote = 'data/mobile/app 存在但还没有 version.json';
  }
}

if (failed) {
  console.error(`\n❌ test-android-shell 失败：${failed} 条（通过 ${passed} 条）`);
  process.exit(1);
}
console.log(`\n✅ test-android-shell 通过：${passed} 条断言`);
console.log(`   APK：${apkNote}`);
