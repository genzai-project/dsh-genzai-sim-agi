// P72-S8：安卓系统级悬浮桌宠门禁（只读/纯逻辑；不构建、不联网、不装手机、不碰用户数据）。
//
// 证明什么：
//   · Manifest 新最小权限集（+SYSTEM_ALERT_WINDOW/FOREGROUND_SERVICE/FOREGROUND_SERVICE_SPECIAL_USE/POST_NOTIFICATIONS），
//     没有无障碍/读屏/截屏/开机自启/存储/相机/定位/通讯录等；唯一 Service 不导出、specialUse、带 subtype property；
//     无 Receiver、无 BOOT_COMPLETED；既有 2 个 Activity/备份关闭/明文配置不动。
//   · 原生代码静态契约：TYPE_APPLICATION_OVERLAY / 半透明 / 不抢焦点 / NOT_TOUCH_MODAL / 透明 WebView / 前台服务真实状态 /
//     锁屏熄屏隐藏停帧、解锁恢复 / 配置变化夹取 / 收起销毁 WebView / 通知与快捷菜单动作 / 桥方法齐全 / 悬浮 WebView 只注入
//     GenzaiOverlayHost（不注入 GenzaiPetBridge/GenzaiShell）；拦截只回 APK assets 白名单、其余 403。
//   · 悬浮页打包副本（7 个 S7 模块）与 mobile/ 逐字节一致；手写悬浮页无网络/无密钥/无聊天模块/透明背景/CSP 严。
//   · overlay-core 纯逻辑用 S3/S7 **合成夹具** motion-mobile-pack（非真成片）跑通：公开清单解析/坏清单拒绝、共享内存缓存的
//     sha256 校验、动作图本地引擎、减少动态静态候选、旧帧包待机/被摸、无缓存诚实占位、轻点反应规划。
// 不证明什么：真机安装/权限弹窗/透明 WebView 里 VP9 alpha 的真实合成/同源 IndexedDB/触摸拖动/锁屏/离线/内存耗电帧率
// ——全部等主人真机验收（G8 未完成），本脚本不生成截图/不冒充真机。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { planMotionAssetPack } from './build-mobile-motion-assets.mjs';
import { publicPetMotionManifest } from '../src/mobile/pet-motion-assets.js';
import { checkOverlayAssets, OVERLAY_VENDOR_FILES, OVERLAY_HAND_FILES } from './build-android-overlay-assets.mjs';
import {
  normalizeOverlayPrefs, parseOverlayManifest, overlayLegacyForm, overlayLegacyRequest, overlayLegacyPat, planOverlayMode,
  motionStateFor, tapOverlay, overlayNoteFor, OVERLAY_PLACEHOLDER_NOTE, sha256HexBytes,
} from '../android/app/src/main/assets/overlay/overlay-core.js';
import { createMemoryPetCacheBackend, createPetAssetCache, petAssetCacheKey } from '../android/app/src/main/assets/overlay/pet-cache.js';
import { createPetAssetLoader } from '../android/app/src/main/assets/overlay/pet-asset-loader.js';
import { motionPlaybackCandidates } from '../android/app/src/main/assets/overlay/pet-motion.js';
import {
  nativeCacheBridge, isValidNativeAssetId, bytesToBase64, listNativeAssets, clearNativeAssets,
  pushPetAssetToNative, computeNativePushPlan, NATIVE_CACHE_CHUNK_BYTES,
} from '../plugins/dsh-genzai-sim-agi/mobile/pet-native-cache-sync.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FIXTURE_PACK = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'test', 'fixtures', 'motion-mobile-pack');
const read = (rel) => {
  const full = path.join(ROOT, ...rel.split('/'));
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
};
const exists = (rel) => fs.existsSync(path.join(ROOT, ...rel.split('/')));
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

let passed = 0;
let failed = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { passed += 1; return; }
  failed += 1;
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
};
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
const has = (text, needle, label) => ok(String(text).includes(needle), label, `缺 ${needle}`);
const hasNot = (text, needle, label) => ok(!String(text).includes(needle), label, `不应出现 ${needle}`);

// ════════════════════════════════════════════════════════════════════════
// 1. 文件与静态契约
// ════════════════════════════════════════════════════════════════════════
const KOTLIN_DIR = 'android/app/src/main/java/ai/genzai/mobile';
const newKotlin = ['PetOverlayService.kt', 'PetOverlayBridge.kt', 'PetOverlayStore.kt', 'PetOverlayAssets.kt', 'OverlayRootLayout.kt', 'OverlayGeometry.kt'];
for (const name of newKotlin) ok(exists(`${KOTLIN_DIR}/${name}`), `存在新 Kotlin 文件：${name}`);
ok(exists('android/app/src/test/java/ai/genzai/mobile/OverlayGeometryTest.kt'), '存在 JVM 单测 OverlayGeometryTest.kt');
ok(exists(`${KOTLIN_DIR}/OverlayMenuModel.kt`), '存在纯逻辑悬浮菜单模型 OverlayMenuModel.kt');
ok(exists('android/app/src/test/java/ai/genzai/mobile/OverlayMenuModelTest.kt'), '存在 JVM 单测 OverlayMenuModelTest.kt（菜单动作语义/长按阈值）');
for (const name of [...OVERLAY_VENDOR_FILES, ...OVERLAY_HAND_FILES]) ok(exists(`android/app/src/main/assets/overlay/${name}`), `APK assets 含 overlay/${name}`);
ok(exists('scripts/build-android-overlay-assets.mjs'), '存在 overlay 打包副本同步脚本');
const vendorIssues = checkOverlayAssets();
ok(vendorIssues.length === 0, 'overlay 打包副本与 mobile/ 逐字节一致', vendorIssues.join('；'));

const manifestRaw = read('android/app/src/main/AndroidManifest.xml');
const manifest = manifestRaw.replace(/<!--[\s\S]*?-->/g, ''); // 注释不算权限/组件
const stripKt = (text) => String(text).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const stripJs = (text) => String(text).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const appGradle = read('android/app/build.gradle.kts');
const mainKt = read(`${KOTLIN_DIR}/MainActivity.kt`);
const prefsKt = read(`${KOTLIN_DIR}/ShellPrefs.kt`);
const serviceKt = read(`${KOTLIN_DIR}/PetOverlayService.kt`);
const bridgeKt = read(`${KOTLIN_DIR}/PetOverlayBridge.kt`);
const storeKt = read(`${KOTLIN_DIR}/PetOverlayStore.kt`);
const layoutKt = read(`${KOTLIN_DIR}/OverlayRootLayout.kt`);
const geometryKt = read(`${KOTLIN_DIR}/OverlayGeometry.kt`);
const assetsKt = read(`${KOTLIN_DIR}/PetOverlayAssets.kt`);
const menuModelKt = read(`${KOTLIN_DIR}/OverlayMenuModel.kt`);
const syncModuleJs = read('plugins/dsh-genzai-sim-agi/mobile/pet-native-cache-sync.js');
const ktNew = [serviceKt, bridgeKt, storeKt, assetsKt, layoutKt, geometryKt].map(stripKt).join('\n');
const overlayHtml = read('android/app/src/main/assets/overlay/index.html');
const overlayCss = read('android/app/src/main/assets/overlay/overlay.css');
const overlayJs = read('android/app/src/main/assets/overlay/overlay.js');
const overlayCore = read('android/app/src/main/assets/overlay/overlay-core.js');

// ── Manifest 权限/组件 ───────────────────────────────────────────────────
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
eq(JSON.stringify(permissions), JSON.stringify(EXPECTED_PERMISSIONS), '权限正好是 旧3 + SYSTEM_ALERT_WINDOW/FOREGROUND_SERVICE/FOREGROUND_SERVICE_SPECIAL_USE/POST_NOTIFICATIONS');
const FORBIDDEN_PERMS = [
  'BIND_ACCESSIBILITY_SERVICE', 'BIND_NOTIFICATION_LISTENER_SERVICE', 'BIND_DEVICE_ADMIN', 'RECEIVE_BOOT_COMPLETED',
  'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE', 'MANAGE_EXTERNAL_STORAGE', 'CAMERA', 'ACCESS_FINE_LOCATION',
  'ACCESS_COARSE_LOCATION', 'ACCESS_BACKGROUND_LOCATION', 'READ_CONTACTS', 'READ_CALL_LOG', 'READ_SMS', 'RECORD_AUDIO',
  'READ_PHONE_STATE', 'QUERY_ALL_PACKAGES', 'REQUEST_IGNORE_BATTERY_OPTIMIZATIONS', 'PROJECT_MEDIA', 'CAPTURE_VIDEO_OUTPUT',
  'FOREGROUND_SERVICE_MEDIA_PROJECTION', 'FOREGROUND_SERVICE_DATA_SYNC', 'FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'FOREGROUND_SERVICE_CONNECTED_DEVICE', 'SYSTEM_ALERT_WINDOW_EXTRA', 'WAKE_LOCK', 'DISABLE_KEYGUARD',
];
for (const name of FORBIDDEN_PERMS) ok(!permissions.some((p) => p.includes(name)), `没有多余权限：${name}`);
ok(!/<receiver\b/.test(manifest), 'Manifest 没有 Receiver（无开机/静态广播接收器）');
ok(!/BOOT_COMPLETED/.test(manifest), 'Manifest 没有 BOOT_COMPLETED');
const activities = [...manifest.matchAll(/<activity\b([\s\S]*?)>/g)].map((m) => (m[1].match(/android:name="([^"]+)"/) ?? [])[1] ?? '');
eq(activities.length, 2, '仍然只有 2 个 Activity');
ok(activities.includes('.MainActivity') && activities.includes('.SettingsActivity'), '两个 Activity 仍是 MainActivity/SettingsActivity');
const services = [...manifest.matchAll(/<service\b([\s\S]*?)<\/service>/g)].map((m) => m[1]);
eq(services.length, 1, 'Manifest 只有 1 个 Service');
const svc = services[0] ?? '';
ok(/android:name="\.PetOverlayService"/.test(svc), 'Service 是 .PetOverlayService');
ok(/android:exported="false"/.test(svc), 'Service 不导出');
ok(/android:foregroundServiceType="specialUse"/.test(svc), 'Service foregroundServiceType=specialUse');
ok(/android:stopWithTask="false"/.test(svc), 'Service stopWithTask=false（不随任务移除而停）');
ok(/<property\s+android:name="android\.app\.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"\s+android:value="overlay_pet"\s*\/>/.test(svc), 'Service 带 PROPERTY_SPECIAL_USE_FGS_SUBTYPE=overlay_pet');
ok(/android:allowBackup="false"/.test(manifest) && /android:usesCleartextTraffic="true"/.test(manifest), '备份关闭/明文配置保持');
ok(/android:networkSecurityConfig="@xml\/network_security_config"/.test(manifest), 'networkSecurityConfig 保持');
ok(!/uses-permission[^>]*android:name="android\.permission\.[^"]*ACCESSIBILITY/.test(manifest), '不申请任何 ACCESSIBILITY 权限');

// ── Kotlin 静态契约 ─────────────────────────────────────────────────────
ok(/android\.app\.Service|:\s*Service\(\)/.test(serviceKt), 'PetOverlayService 继承 Service');
for (const [needle, label] of [
  ['TYPE_APPLICATION_OVERLAY', '窗口类型 TYPE_APPLICATION_OVERLAY'],
  ['PixelFormat.TRANSLUCENT', '窗口 PixelFormat.TRANSLUCENT'],
  ['FLAG_NOT_FOCUSABLE', 'FLAG_NOT_FOCUSABLE（不抢焦点/输入法）'],
  ['FLAG_NOT_TOUCH_MODAL', 'FLAG_NOT_TOUCH_MODAL（窗外触摸透传）'],
  ['setBackgroundColor(Color.TRANSPARENT)', 'WebView 背景透明'],
  ['Settings.canDrawOverlays(', '真实查询 canDrawOverlays'],
  ['FOREGROUND_SERVICE_TYPE_SPECIAL_USE', 'startForeground 类型 specialUse'],
  ['START_NOT_STICKY', 'START_NOT_STICKY 不自动重启'],
  ['Intent.ACTION_SCREEN_OFF', '监听熄屏'],
  ['Intent.ACTION_SCREEN_ON', '监听亮屏'],
  ['Intent.ACTION_USER_PRESENT', '监听解锁'],
  ['override fun onConfigurationChanged', '横竖屏/分辨率变化回调'],
  ['override fun shouldInterceptRequest', '本地资产拦截'],
  ['shouldOverrideUrlLoading', '悬浮 WebView 导航一律拦下'],
  ['onRenderProcessGone', '渲染进程被回收时重建'],
  ['removeViewImmediate', '收起/关闭移除窗口视图'],
  ['setCollapsed(', '收起/展开状态'],
  ['stopSelf()', '关闭悬浮停服务'],
  ['GenzaiOverlayHost', '悬浮页只注入 GenzaiOverlayHost'],
  ['getManifest', '宿主桥提供公开清单'],
  ['getPreferences', '宿主桥提供本地偏好'],
  ['fun report(', '宿主桥回报模式/统计'],
  ['IMPORTANCE_LOW', '通知渠道低打扰'],
  ['ACTION_SCREEN_OFF', '屏幕状态分支'],
  ['setShowBadge(false)', '通知不角标'],
  ['addAction(0,', '通知动作按钮（收起/关闭/回 App）'],
].map(([n, l]) => [n, l])) has(serviceKt, needle, label);
ok(/webView\?\.evaluateJavascript|webView\?\.let|evaluate\("try\{window\.__genzaiOverlay/.test(serviceKt) && /__genzaiOverlay&&window\.__genzaiOverlay\.suspend/.test(serviceKt), '页面 suspend 调用（锁屏/收起）');
ok(/__genzaiOverlay&&window\.__genzaiOverlay\.resume/.test(serviceKt), '页面 resume 调用（解锁）');
ok(/__genzaiOverlay&&window\.__genzaiOverlay\.tap/.test(serviceKt), '页面 tap 调用（轻点反应）');
ok(/OverlayGeometry\.clamp\(/.test(serviceKt) && /OverlayGeometry\.defaultPosition\(/.test(serviceKt), '拖动/改尺寸/旋转用 OverlayGeometry 夹取');
ok(/updateViewLayout\(/.test(serviceKt), '拖动用 updateViewLayout 移动窗口');
ok(/\.destroy\(\)/.test(serviceKt), '收起/关闭销毁 WebView');
ok(/overlayMode = "off"/.test(serviceKt), 'teardown 清渲染状态');
ok(/getSystemService\(KeyguardManager::class\.java\)\?\.isKeyguardLocked/.test(serviceKt), '锁屏判断用 KeyguardManager.isKeyguardLocked');
ok(/PowerManager::class\.java\)\?\.isInteractive/.test(serviceKt), '亮屏判断用 PowerManager.isInteractive');
ok(/RECEIVER_NOT_EXPORTED/.test(serviceKt), '屏幕广播接收器 NOT_EXPORTED');
ok(/overlaySize/.test(serviceKt) && /overlayReduceMotion/.test(serviceKt) && /overlayAutoActivity/.test(serviceKt), '大小/减少动态/自动活动偏好被服务读取');
ok(/R\.drawable\.ic_stat_pet/.test(serviceKt) && exists('android/app/src/main/res/drawable/ic_stat_pet.xml'), '通知小图标资源存在');
ok(/RadioGroup\(this\)/.test(serviceKt) && /CheckBox\(this\)/.test(serviceKt) && /OverlayMenuModel\.SIZE_LABELS/.test(serviceKt) && /OverlayMenuModel\.buttonLabels\(\)/.test(serviceKt) && /回 App/.test(serviceKt), '快捷菜单含大小/减少动态/自动活动/回 App/关闭（按钮文案来自 OverlayMenuModel.buttonLabels：完成/收起/关闭悬浮）');
has(serviceKt, 'FLAG_IMMUTABLE', 'PendingIntent 使用 FLAG_IMMUTABLE');
has(serviceKt, 'onBaseUrlChanged', '网关地址变化时悬浮页切同源');
has(serviceKt, 'onPreferencesChanged', '偏好变化即时应用（窗口尺寸/页面重载）');
has(serviceKt, 'onAssetsChanged', '公开清单变化时重载本地页');

// 悬浮 WebView 不注入主桥；主 WebView 才注入 GenzaiPetBridge。
hasNot(serviceKt, '"GenzaiPetBridge"', '悬浮服务不注入 GenzaiPetBridge');
hasNot(serviceKt, '"GenzaiShell"', '悬浮服务不注入 GenzaiShell');
ok(/webView\.addJavascriptInterface\(SaveBridge\(\), "GenzaiShell"\)/.test(mainKt), '主 WebView 仍注入 GenzaiShell');
ok(/webView\.addJavascriptInterface\(petBridge, "GenzaiPetBridge"\)/.test(mainKt), '主 WebView 注入 GenzaiPetBridge');
has(mainKt, 'petBridge.notePageUrl(url)', '主 WebView 记录网关来源');
has(mainKt, 'PetOverlayService.instance?.onBaseUrlChanged()', 'MainActivity 通知悬浮服务网关地址变化');
has(mainKt, 'petBridge = PetOverlayBridge(this)', 'PetOverlayBridge 在主 Activity 创建');
ok(/lastGatewayPage\s*=\s*if \(!url\.isNullOrEmpty\(\) && GatewayPolicy\.isGateway\(url, ShellPrefs\(app\)\.baseUrl\)\) url else ""/.test(bridgeKt), '桥按 UI 线程记录的网关页快照做来源校验（不跨线程读 WebView.url）');
has(bridgeKt, 'Manifest.permission.POST_NOTIFICATIONS', '桥处理通知权限请求');
has(bridgeKt, 'activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS)', 'Android 13+ 请求 POST_NOTIFICATIONS（不阻塞悬浮）');

// 危险 API/越权面：新增 Kotlin 不得出现。
const FORBIDDEN_KT = [
  [/AccessibilityService|BIND_ACCESSIBILITY_SERVICE|AccessibilityNodeInfo|dispatchGesture|performGlobalAction/, '无障碍/代点 API'],
  [/MediaProjection|createScreenCaptureIntent|ImageReader|takeScreenshot/, '截屏/录屏 API'],
  [/getWindows\s*\(|ActivityManager\.RunningAppProcessInfo|UsageStatsManager|QUERY_ALL_PACKAGES/, '读其它 App/装包列表'],
  [/BOOT_COMPLETED|RECEIVE_BOOT_COMPLETED/, '开机广播'],
  [/REQUEST_IGNORE_BATTERY_OPTIMIZATIONS/, '忽略电池优化'],
  [/loadDataWithBaseURL|file:\/\/|allowFileAccess\s*=\s*true|allowUniversalAccessFromFileURLs\s*=\s*true/, '放宽本地文件访问'],
  [/setWebContentsDebuggingEnabled\(true\)/, '悬浮 WebView 开调试'],
  [/GenzaiPetBridge|GenzaiShell/, '悬浮代码暴露主桥名'],
  [/aes|encrypt|decrypt|deviceKey|sessionKey|pairing/i, '悬浮原生代码不碰会话密钥/加解密'],
];
for (const [re, label] of FORBIDDEN_KT) ok(!re.test(ktNew), `新增 Kotlin 不出现：${label}`);
ok(/webUrl\.isNullOrEmpty|OPEN_ASSETS|OVERLAY_ASSETS/.test(serviceKt), '悬浮资产走白名单映射');

// 拦截只允许 /__genzai_overlay/<白名单>，其它 403。
ok(/!path\.startsWith\(OVERLAY_PATH_PREFIX\)/.test(serviceKt) && /VAL\s*OVERLAY_ASSETS|OVERLAY_ASSETS\[name\]\s*\?:\s*return deny\(\)/.test(serviceKt), '拦截只放行 OVERLAY_ASSETS 白名单，其它 403');
ok(/scheme != "http"/.test(serviceKt), '拦截只接受 http 本地回环');
ok(/assets\.open\("overlay\/\$name"\)/.test(serviceKt), '拦截从 APK assets/overlay 读取');
ok(/name\.contains\('\/'\)/.test(serviceKt) && /name\.contains\("\.\."\)/.test(serviceKt), '拦截拒绝路径穿越');
const assetMap = [...serviceKt.matchAll(/"([a-z0-9.\-]+)" to "(text\/html|text\/css|text\/javascript)"/g)].map((m) => m[1]);
for (const name of [...OVERLAY_VENDOR_FILES, ...OVERLAY_HAND_FILES]) ok(assetMap.includes(name), `拦截白名单含 ${name}`);
eq(assetMap.length, OVERLAY_VENDOR_FILES.length + OVERLAY_HAND_FILES.length, '拦截白名单不多不少（11 个）');
has(serviceKt, 'allowFileAccess = false', '悬浮 WebView allowFileAccess=false');
has(serviceKt, 'allowContentAccess = false', '悬浮 WebView allowContentAccess=false');
has(serviceKt, 'MIXED_CONTENT_NEVER_ALLOW', '悬浮 WebView 禁混合内容');
has(serviceKt, 'javaScriptCanOpenWindowsAutomatically = false', '悬浮 WebView 禁脚本开窗');
has(serviceKt, 'setSupportMultipleWindows(false)', '悬浮 WebView 禁多窗口');
has(serviceKt, 'setGeolocationEnabled(false)', '悬浮 WebView 禁定位');
has(serviceKt, 'addJavascriptInterface(OverlayHost(), "GenzaiOverlayHost")', '悬浮 WebView 只注入 OverlayHost');

// ── 桥方法/返回字段 ──────────────────────────────────────────────────────
for (const method of ['getStatus', 'setOverlayEnabled', 'openOverlaySettings', 'getPreferences', 'setPreferences', 'setPetAssets', 'reportCacheStats', 'getCacheInfo']) {
  ok(new RegExp(`@JavascriptInterface\\s+fun ${method}\\(`).test(bridgeKt), `桥有 @JavascriptInterface ${method}()`);
}
for (const field of ['"supported"', '"overlayEnabled"', '"serviceRunning"', '"overlayPermission"', '"notificationPermission"', '"notificationsEnabled"', '"collapsed"', '"code"', '"cache"', '"entries"', '"bytes"', '"ok"']) has(bridgeKt, `.put(${field}`, `桥状态字段 ${field}`);
for (const code of ['PET_NATIVE_PERMISSION', 'PET_NATIVE_SERVICE_STOPPED', 'PET_NATIVE_SOURCE', 'PET_NATIVE_ERROR', 'PET_NATIVE_BAD_PREFS', 'PET_NATIVE_BAD_MANIFEST']) has(bridgeKt, code, `桥短码 ${code}`);
has(bridgeKt, 'Settings.ACTION_MANAGE_OVERLAY_PERMISSION', '拉起系统「显示在其他应用上层」页');
has(bridgeKt, 'Uri.parse("package:" + app.packageName)', '授权页带 package: 直达本应用');
has(bridgeKt, 'ContextCompat.startForegroundService(app, Intent(app, PetOverlayService::class.java).setAction(PetOverlayService.ACTION_START))', '已授权后以 ACTION_START 启动前台服务（用户明确开启才展开）');
has(bridgeKt, 'waitUntil(1500L) { PetOverlayService.isRunning() }', '启动后等待真实 running 再回包');
has(bridgeKt, 'waitUntil(1200L) { !PetOverlayService.isRunning() }', '停止后等待真实 stopped 再回包');
has(bridgeKt, 'Manifest.permission.POST_NOTIFICATIONS', 'Android 13+ 请求通知权限');
ok(/NotificationManagerCompat\.from\(app\)\.areNotificationsEnabled\(\)/.test(bridgeKt), 'notificationsEnabled 读系统真实状态');
ok(/if \(Build\.VERSION\.SDK_INT < 33\) return "granted"/.test(bridgeKt), 'Android 12- 通知权限按 granted 口径');
ok(/if \(!sourceOk\(\)\) return reply\(false, "PET_NATIVE_SOURCE"\)/.test(bridgeKt), '修改类桥方法校验网关来源');
ok(/class PetOverlayBridge\(private val activity: Activity/.test(bridgeKt), '桥类持有 Activity（请求通知权限/起系统页）');
has(prefsKt, 'overlayEnabled', 'ShellPrefs 存期望开关');
has(prefsKt, 'overlayCollapsed', 'ShellPrefs 存收起状态');
has(prefsKt, 'overlaySize', 'ShellPrefs 存大小');
has(prefsKt, 'overlayReduceMotion', 'ShellPrefs 存减少动态');
has(prefsKt, 'overlayAutoActivity', 'ShellPrefs 存自动活动');
ok(/OverlayGeometry\.normalizeSize/.test(prefsKt), 'ShellPrefs 大小走白名单归一化');
has(storeKt, 'MAX_MANIFEST_BYTES = 512 * 1024', '公开清单落盘上限 512KB');
has(storeKt, 'if (parsed.has("legacy")', '只保留 legacy 公开根');
has(storeKt, 'if (parsed.has("motion")', '只保留 motion 公开根');
has(storeKt, 'filesDir', '清单写应用内部 filesDir');
has(storeKt, 'renameTo(dst)', '清单写临时文件再 rename');
// fix5：长按菜单改为 WindowManager 自定义 overlay 视图（不用系统对话框，不会因 BadToken/主题把服务带崩）。
hasNot(serviceKt, 'AlertDialog', 'PetOverlayService 不再使用 AlertDialog');
hasNot(serviceKt, 'menuDialog', 'PetOverlayService 不再有 menuDialog 字段');
hasNot(serviceKt, 'Dialog(', 'PetOverlayService 不创建任何 Dialog');
ok(/import androidx\.appcompat\.app\.AlertDialog/.test(serviceKt) === false, 'PetOverlayService 不 import AlertDialog');
has(serviceKt, 'private var menuView: View? = null', '自定义菜单根视图 menuView（WindowManager overlay）');
has(serviceKt, 'private fun dismissQuickMenu()', 'dismissQuickMenu 只移除菜单自己的窗口');
ok(/private fun dismissQuickMenu\(\)[\s\S]{0,350}windowManager\.removeViewImmediate\(view\)/.test(serviceKt), 'dismissQuickMenu 仅 removeViewImmediate(menu view)，不触碰宠物窗口/服务');
ok(/private fun showQuickMenu\(\)[\s\S]{0,240}if \(destroyed\) return[\s\S]{0,120}if \(menuView != null\) return[\s\S]{0,120}try \{/.test(serviceKt), 'showQuickMenu 整体在 try 内、重复调用不叠加');
has(serviceKt, 'WindowManager.LayoutParams(\n                WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT,\n                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,\n                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,\n                PixelFormat.TRANSLUCENT,', '菜单用独立全屏 TYPE_APPLICATION_OVERLAY 窗口（PixelFormat.TRANSLUCENT）');
has(serviceKt, 'windowManager.addView(root, lp)', '菜单通过 windowManager.addView 显示（不是 dialog.show）');
has(serviceKt, 'menuView = root', '记录 menuView 供关闭');
ok(/private fun showQuickMenu\(\)[\s\S]*?windowManager\.addView\(root, lp\)[\s\S]*?catch \(_: Exception\) \{[\s\S]{0,200}dismissQuickMenu\(\)[\s\S]{0,80}\}/.test(serviceKt.slice(serviceKt.indexOf('private fun showQuickMenu()'))), '菜单 addView 任何异常被 catch：只关菜单，不停止服务/不销毁宠物窗口');
ok(/catch \(_: Exception\) \{\s*\/\/ 菜单打不开[^\n]*\n\s*dismissQuickMenu\(\)\s*\}/.test(serviceKt.slice(serviceKt.indexOf('private fun showQuickMenu()'))), 'showQuickMenu 的 catch 只 dismissQuickMenu 清半成品，不调用 stopOverlay/stopSelf/teardownOverlay（宠物窗口/服务保留）');
has(serviceKt, 'setOnClickListener { dismissQuickMenu() }', '点菜单遮罩空白处关闭菜单');
has(serviceKt, 'KeyEvent.KEYCODE_BACK', '菜单自己处理返回键关闭');
has(serviceKt, 'private fun handleMenuAction(action: OverlayMenuModel.Action, applyChoice: () -> Unit)', '菜单动作统一入口 handleMenuAction');
has(serviceKt, 'try { handleMenuAction(OverlayMenuModel.actionForButton(index), applyChoice) } catch (_: Exception) { dismissQuickMenu() }', '菜单按钮回调也兜异常（只关菜单）');
has(serviceKt, 'OverlayMenuModel.Action.BACK_TO_APP -> openApp()', '菜单「回 App」→ openApp（不动宠物/服务）');
has(serviceKt, 'OverlayMenuModel.Action.COLLAPSE -> {\n                    setCollapsed(true)', '菜单「收起」→ setCollapsed(true)');
has(serviceKt, 'OverlayMenuModel.Action.CLOSE -> stopOverlay()', '菜单「关闭悬浮」→ stopOverlay() 真正停止');
has(serviceKt, 'text = "回 App（角色页 → 桌宠）"', '菜单含回 App 按钮');
ok(/for \(\(value, label\) in OverlayMenuModel\.SIZE_LABELS\)/.test(serviceKt) && /RadioGroup\(this\)/.test(serviceKt), '菜单含大小单选（来自 SIZE_LABELS）');
has(serviceKt, 'text = "减少动态（只显示静态样子）"', '菜单含减少动态复选');
has(serviceKt, 'text = "自动活动（手机本地自己动）"', '菜单含自动活动复选');
has(serviceKt, 'OverlayMenuModel.normalizeChoice(picked, reduce.isChecked, auto.isChecked)', '菜单应用偏好走纯模型归一化');
ok(/override fun onLongPress\(\) \{\s*showQuickMenu\(\)\s*\}/.test(serviceKt), '长按回调直接 showQuickMenu（内部兜异常，不崩服务）');
has(serviceKt, 'dismissQuickMenu()', 'onDestroy/hideForLock/teardown 里清理菜单窗口');
ok(/private fun teardownOverlay\(\) \{\s*dismissQuickMenu\(\)/.test(serviceKt), 'teardownOverlay 先关闭菜单窗口');
ok(/private fun hideForLock\(\) \{\s*hiddenForLock = true\s*dismissQuickMenu\(\)/.test(serviceKt), '锁屏/熄屏隐藏时关闭菜单');
ok(/onDestroy\(\) \{\s*destroyed = true\s*handler\.removeCallbacksAndMessages\(null\)\s*dismissQuickMenu\(\)/.test(serviceKt), 'onDestroy 关闭菜单窗口');
ok(/override fun onTouchEvent\(event: MotionEvent\)[\s\S]{0,1600}ACTION_UP -> \{[\s\S]{0,300}if \(dragging\)[\s\S]{0,200}onDragEnd\(\)[\s\S]{0,200}\} else if \(!longFired\)[\s\S]{0,200}performClick\(\)[\s\S]{0,80}listener\.onTap\(\)/.test(layoutKt), '长按已触发（longFired=true）时 ACTION_UP 不触发轻点、不阻塞触摸流返回 true');
has(menuModelKt, 'const val LONG_PRESS_MS = 500L', 'OverlayMenuModel.LONG_PRESS_MS=500');
has(menuModelKt, 'enum class Action { BACK_TO_APP, DONE, COLLAPSE, CLOSE }', 'OverlayMenuModel.Action 四个动作');
has(menuModelKt, 'fun keepsOverlay(action: Action): Boolean = action != Action.CLOSE', '模型：只有关闭动作停止悬浮');
has(menuModelKt, 'fun collapses(action: Action): Boolean = action == Action.COLLAPSE', '模型：只有收起动作收起');
has(menuModelKt, 'fun opensApp(action: Action): Boolean = action == Action.BACK_TO_APP', '模型：只有回 App 动作打开主界面');

// 触摸（fix4）：根容器一律接管全部触摸（无常驻「⋯」按钮/无菜单命中区）；长按固定 500ms；拖动/点击/取消互斥。
has(layoutKt, 'override fun onInterceptTouchEvent', '根容器拦截触摸');
for (const n of ['ACTION_DOWN', 'ACTION_MOVE', 'ACTION_UP', 'ACTION_CANCEL', 'listener.onDragTo(startWinX + dx.roundToInt(), startWinY + dy.roundToInt())', 'listener.onLongPress()', 'listener.onTap()', 'listener.onDragStart()', 'listener.onDragEnd()', 'scaledTouchSlop', 'private val longPressMs = 500L', 'removeCallbacks(longPress)', 'postDelayed(longPress, longPressMs)', 'performClick()']) has(layoutKt, n, `触摸逻辑 ${n}`);
ok(/override fun onInterceptTouchEvent\(ev: MotionEvent\): Boolean = true/.test(layoutKt), '根容器 onInterceptTouchEvent 一律 true（WebView/子 View 收不到触摸）');
ok(/if \(!dragging && !longFired\) \{\s*longFired = true\s*listener\.onLongPress\(\)/.test(layoutKt), '长按回调仅在未拖动且未触发过长按时触发一次');
ok(/ACTION_MOVE[\s\S]{0,500}hypot\(dx\.toDouble\(\), dy\.toDouble\(\)\) > slop[\s\S]{0,200}dragging = true[\s\S]{0,120}removeCallbacks\(longPress\)/.test(layoutKt), '移动超过 touchSlop → 进入拖动并取消长按');
ok(/ACTION_UP[\s\S]{0,600}if \(dragging\)[\s\S]{0,200}onDragEnd\(\)[\s\S]{0,200}else if \(!longFired\)[\s\S]{0,200}onTap\(\)/.test(layoutKt), '抬起：拖动结束不算轻点；长按已触发不再补轻点；否则轻点');
ok(/ACTION_CANCEL[\s\S]{0,400}removeCallbacks\(longPress\)/.test(layoutKt), 'ACTION_CANCEL 取消长按计时（不算轻点）');
hasNot(layoutKt, 'setMenuHitTest', '根容器不再有菜单按钮命中测试（无 ⋯ 按钮）');
hasNot(layoutKt, 'getLongPressTimeout', '长按阈值固定 500ms（不用 ROM 差异的 getLongPressTimeout）');
ok(/hypot/.test(layoutKt), '拖动阈值用 touchSlop 距离');
// fix4：不再有常驻「⋯」按钮/菜单按钮字段/命中测试；服务窗口只放根容器 + WebView。
hasNot(serviceKt, 'menuButton', 'PetOverlayService 不再有 menuButton 字段/赋值');
hasNot(serviceKt, 'setMenuHitTest', 'PetOverlayService 不再设置菜单按钮命中测试');
hasNot(serviceKt, 'text = "⋯"', 'PetOverlayService 不再创建常驻 ⋯ 按钮');
ok(!/GradientDrawable\.OVAL/.test(serviceKt) && /cornerRadius = dp\(16\)\.toFloat\(\)/.test(serviceKt), '不再创建圆形 ⋯ 按钮背景（GradientDrawable 只用于圆角菜单面板）');
ok(/root\.addView\(wv, FrameLayout\.LayoutParams\(FrameLayout\.LayoutParams\.MATCH_PARENT, FrameLayout\.LayoutParams\.MATCH_PARENT\)\)\s*\n\s*return try/.test(serviceKt), '悬浮窗口只 addView(WebView) 后直接返回（没有额外按钮/浮层）');
hasNot(overlayHtml, '⋯', 'index.html 没有常驻 ⋯ 按钮');
hasNot(overlayCss, 'overlay-menu', 'overlay.css 没有常驻菜单按钮样式');
// fix4：START_STICKY 自愈、null intent、用户关闭不复活、收起尊重、看门狗、MainActivity 回前台/网络自愈。
has(serviceKt, 'return START_STICKY', '服务正常/收起/粘性重启返回 START_STICKY');
has(serviceKt, 'const val ACTION_START = "ai.genzai.mobile.action.OVERLAY_START"', '新增 ACTION_START（用户明确开启才展开）');
has(serviceKt, 'if (!prefs.overlayEnabled) {\n            try { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) } catch (_: Exception) {}\n            foregroundStarted = false\n            stopSelf()\n            return START_NOT_STICKY\n        }', 'overlayEnabled=false（用户明确关闭）时粘性重启/补发 Intent 不复活，直接停');
has(serviceKt, 'if (intent?.action == ACTION_STOP) {\n            stopOverlay()\n            return START_NOT_STICKY', '通知/菜单关闭（ACTION_STOP）→ stopOverlay + START_NOT_STICKY（保持关闭）');
ok(/ACTION_START -> \{[\s\S]{0,300}prefs\.overlayCollapsed = false[\s\S]{0,200}ensureOverlay\(\)/.test(serviceKt), 'ACTION_START（用户明确开启）才展开并 ensureOverlay');
ok(/else -> \{[\s\S]{0,400}updateNotification\(\)[\s\S]{0,200}if \(!prefs\.overlayCollapsed\) ensureOverlay\(\)/.test(serviceKt), 'null intent/普通启动/粘性重启：尊重收起状态，不擅自展开/关闭');
has(serviceKt, 'private val watchdog = object : Runnable', '服务有窗口看门狗 Runnable');
has(serviceKt, 'if (!prefs.overlayEnabled) return // 用户明确关闭：保持关闭，不再自愈', '看门狗：用户明确关闭后不再自愈');
has(serviceKt, 'if (prefs.overlayCollapsed) { scheduleWatchdog(); return } // 尊重收起', '看门狗：收起状态只重排计时，不重建窗口');
has(serviceKt, 'else if (!root.isAttachedToWindow) {\n                // 窗口被系统/异常移除：销毁残留渲染并按期望重建（仅当用户仍期望开着且未收起）。\n                teardownOverlay()\n                ensureOverlay()\n            }', '看门狗：窗口被移除（!isAttachedToWindow）→ teardown + ensureOverlay 重建');
has(serviceKt, 'private fun scheduleWatchdog(delayMs: Long = WATCHDOG_MS)', '看门狗调度 helper');
has(serviceKt, 'private const val WATCHDOG_MS = 8000L', '看门狗 8 秒周期');
ok(/if \(root == null \|\| wv == null\) \{\s*ensureOverlay\(\)/.test(serviceKt), '看门狗：窗口/WebView 为空 → 重建');
has(serviceKt, 'fun healIfNeeded()', 'healIfNeeded：回前台/自愈时重建缺失窗口');
ok(/fun healIfNeeded\(\)[\s\S]{0,500}if \(prefs\.overlayCollapsed\) \{ updateNotification\(\); return \}/.test(serviceKt), 'healIfNeeded 尊重收起（只保通知，不展开）');
has(serviceKt, 'fun ensureAliveIfWanted(context: Context)', 'companion: ensureAliveIfWanted 自愈入口');
ok(/fun ensureAliveIfWanted\(context: Context\)[\s\S]{0,400}if \(!prefs\.overlayEnabled\) return/.test(serviceKt), 'ensureAliveIfWanted：只有用户期望开着才动作');
ok(/fun ensureAliveIfWanted\(context: Context\)[\s\S]{0,1200}if \(running == null\)[\s\S]{0,400}ContextCompat\.startForegroundService\(ctx, Intent\(ctx, PetOverlayService::class\.java\)\)[\s\S]{0,400}else \{[\s\S]{0,200}running\.handler\.post \{ running\.healIfNeeded\(\) \}/.test(serviceKt), 'ensureAliveIfWanted：服务不在→startForegroundService；在跑→主线程 healIfNeeded');
has(serviceKt, 'fun onDestroy()', 'onDestroy 清 instance（进程被杀后 isRunning 真实为 false）');
ok(/onDestroy\(\)[\s\S]{0,600}if \(instance === this\) instance = null/.test(serviceKt), 'onDestroy 清空 instance（不谎报运行中）');
ok(!/stopService\([^\n]*\)/.test(mainKt), 'MainActivity 不会 stopService 悬浮服务（重建/切图库/回页面不误停）');
has(mainKt, 'override fun onResume()', 'MainActivity.onResume 存在');
ok(/override fun onResume\(\)[\s\S]{0,600}PetOverlayService\.ensureAliveIfWanted\(this\)/.test(mainKt), 'MainActivity.onResume 调 ensureAliveIfWanted 自愈');
ok(/override fun onAvailable\(network: Network\)[\s\S]{0,600}PetOverlayService\.ensureAliveIfWanted\(this@MainActivity\)/.test(mainKt), '网络恢复（onAvailable）也调 ensureAliveIfWanted 自愈');
ok(/instance = this\s*\n\s*scheduleWatchdog\(\)\s*\n\s*\}/.test(serviceKt), 'onCreate 末尾启动看门狗（onDestroy removeCallbacksAndMessages 取消）');
has(mainKt, 'onRenderProcessGone', 'MainActivity 渲染进程回收重建逻辑保留');
ok(/fun onRenderProcessGone[\s\S]{0,500}rebuildWebViewAfterCrash\(\)/.test(serviceKt), '悬浮 WebView onRenderProcessGone → rebuildWebViewAfterCrash 重建');
ok(/private fun rebuildWebViewAfterCrash\(\)[\s\S]{0,250}teardownOverlay\(\)[\s\S]{0,200}if \(!hiddenForLock && !prefs\.overlayCollapsed\) ensureOverlay\(\)/.test(serviceKt), 'rebuildWebViewAfterCrash：清旧窗口 + 按期望重建（收起/锁屏时不强开）');
// 几何纯逻辑。
has(geometryKt, 'object OverlayGeometry', 'OverlayGeometry 纯对象');
has(geometryKt, 'fun windowPx(size: String?, density: Float)', 'windowPx');
has(geometryKt, 'fun clamp(x: Int, y: Int, width: Int, height: Int, safe: RectI)', 'clamp');
has(geometryKt, 'fun defaultPosition(width: Int, height: Int, safe: RectI)', 'defaultPosition');
ok(!/^import android\./m.test(geometryKt), 'OverlayGeometry 不依赖 Android 框架（可 JVM 单测）');

// ── Gradle：仅新增 JVM 测试依赖 ──────────────────────────────────────────
const implDeps = [...appGradle.matchAll(/^\s*implementation\("([^"]+)"\)/gm)].map((m) => m[1]);
eq(implDeps.length, 4, 'implementation 依赖仍只有 4 个（core-ktx/appcompat/activity-ktx/biometric）');
ok(/testImplementation\("junit:junit:4\.13\.2"\)/.test(appGradle), '仅新增 testImplementation junit 4.13.2（不进 APK）');
ok(/compileSdk\s*=\s*35/.test(appGradle) && /minSdk\s*=\s*26/.test(appGradle) && /targetSdk\s*=\s*35/.test(appGradle), 'SDK 版本不变（compile/target 35，min 26）');
ok(/applicationId\s*=\s*"ai\.genzai\.mobile"/.test(appGradle) && /namespace\s*=\s*"ai\.genzai\.mobile"/.test(appGradle), '包名/命名空间不变');

// ── 悬浮页（assets/overlay）安全/职责静态检查 ─────────────────────────────
const pageJs = `${overlayJs}\n${overlayCore}`;
has(overlayHtml, "default-src 'none'", '悬浮页 CSP default-src none');
has(overlayHtml, "script-src 'self'", '悬浮页 CSP script-src self');
has(overlayHtml, "connect-src 'none'", '悬浮页 CSP 禁一切网络连接');
has(overlayHtml, "media-src 'self' blob:", '悬浮页 CSP 只允许本地/blob 视频');
has(overlayHtml, "img-src 'self' blob: data:", '悬浮页 CSP 只允许本地/blob 图片');
has(overlayHtml, 'type="module" src="./overlay.js"', '悬浮页以 ES module 加载本地 overlay.js');
has(overlayCss, 'background: transparent !important', '悬浮页 html/body 透明');
has(overlayCss, '[hidden] {\n  display: none !important;', '[hidden] 强制隐藏（避免 .pet-player-media 覆盖）');
has(overlayCss, '.pet-player-media', '包含 S7 player 最小样式');
has(overlayCss, 'prefers-reduced-motion: reduce', '系统减少动效时停 CSS 动画');
// ── P72-S8-fix2：占位「她」大圆泡真机残留 + 「手机本地」badge 压脚的保护 ───────────
hasNot(overlayHtml, 'overlay-badge', 'index.html 不再渲染底部「手机本地」胶囊');
hasNot(overlayHtml, 'id="badge"', 'index.html 没有 badge 节点');
hasNot(overlayCss, '.overlay-badge', 'overlay.css 不再有脚底 badge 样式（不挡人物）');
has(overlayCss, '.overlay-host.has-media .pet-player-placeholder', 'CSS：有媒体时强制隐藏占位（has-media 后备）');
has(overlayCss, '.overlay-host.is-loading .pet-player-placeholder', 'CSS：加载媒体时也不显示大占位泡（is-loading 后备）');
has(overlayCss, 'visibility: hidden !important;', 'CSS：hidden/占位用 visibility hidden !important');
ok(/\.pet-player-placeholder \{[\s\S]{0,400}width: 22%;/.test(overlayCss), '占位样式缩小（22%），不再是大圆泡盖住人物');
hasNot(overlayJs, 'overlay-badge', 'overlay.js 不引用 badge 样式');
hasNot(overlayJs, 'badge.textContent', 'overlay.js 不再更新 badge 文案');
hasNot(overlayJs, "getElementById('badge')", 'overlay.js 不再查找 badge 节点');
for (const [needle, label] of [
  ['syncStageVisibility', 'overlay.js 有按 player.view() 强制舞台互斥的 syncStageVisibility()'],
  ['wantPlaceholder', '只有真 placeholder 状态才挂回占位'],
  ['layer.removeChild(node)', '媒体显示时把占位节点从 DOM 真正移除（逐层处理）'],
  ["node.style.setProperty('display', 'none', 'important')", '占位/隐藏层三保险之一：内联 display none !important'],
  ["node.setAttribute('hidden', '')", '占位/隐藏层三保险之一：hidden 属性字符串'],
  ['const layers = [[els.video, kind === \'video\'], [els.image, kind === \'image\'], [els.whale, kind === \'whale\']]', 'video/image/whale 三层按当前 kind 互斥显示，其余显式隐藏'],
  ['beginStageLoading()', 'show() 加载期间加 is-loading 隐藏占位'],
  ['endStageLoading()', 'show() 结束后去 is-loading 并同步舞台可见性'],
  ['while (layer.firstChild) layer.removeChild(layer.firstChild)', '重启/切换 player 时彻底清空两层旧节点（防旧占位泡/旧媒体残留）'],
  ["stageHost.classList.toggle('has-media', baseHasMedia)", 'stageHost.has-media 与 base 层真实媒体状态同步'],
  ['player.elements', 'overlay.js 通过 player.elements 管理节点'],
]) has(overlayJs, needle, label);
// S7 共享播放器（mobile/pet-player.js）与 APK 内副本同口径加固：hideVisuals/playVideo/playImage/playWhale/showPlaceholder 都保证占位不双层。
const petPlayerMobile = read('plugins/dsh-genzai-sim-agi/mobile/pet-player.js');
const petPlayerVendor = read('android/app/src/main/assets/overlay/pet-player.js');
eq(petPlayerMobile, petPlayerVendor, 'pet-player.js 打包副本与 mobile/ 源逐字节一致（含 fix2）');
for (const [text, tag] of [[petPlayerMobile, 'mobile 源'], [petPlayerVendor, 'APK 副本']]) {
  has(text, 'function setPlaceholderShown(show)', `${tag}：有 setPlaceholderShown 三保险 helper`);
  has(text, "placeholder.hidden = !show;", `${tag}：hidden 属性`);
  has(text, "placeholder.setAttribute('hidden', '')", `${tag}：字符串 hidden 属性`);
  hasNot(text, 'placeholder.style', `${tag}：保持 S7『player 不写内联 style』约定（内联 style + DOM 移除在 overlay.js 做）`);
  has(text, 'setPlaceholderShown(false);\n  }\n\n  /** 停止一切播放', `${tag}：hideVisuals() 也隐藏占位（媒体/占位不同时可见）`);
  ok((text.match(/setPlaceholderShown\(false\);/g) || []).length >= 4, `${tag}：hideVisuals/playVideo/playImage/playWhale 都调 setPlaceholderShown(false)`);
  ok((text.match(/setPlaceholderShown\(true\);/g) || []).length >= 3, `${tag}：release/showPlaceholder/show 显式恢复占位并清内联 display`);
  ok(!/placeholder\.hidden\s*=\s*(true|false)/.test(text.replace('placeholder.hidden = !show;', '')), `${tag}：不再有绕过 helper 的 placeholder.hidden 直接赋值`);
}
for (const [needle, label] of [
  ['createNativeAssetCache', 'P72-S8-fix：从原生共享缓存读字节的适配器（不再用 IndexedDB）'],
  ['createPetAssetLoader', '复用 S7 校验加载器（pet-asset-loader.js，对原生字节再做 sha256 校验）'],
  ['createPetPlayer', '复用 S7 播放器（pet-player.js）'],
  ['planOverlayMode', '本地模式规划（动作图/旧帧/占位）'],
  ['allowNetwork: false', '设置 allowNetwork: false（不联网）'],
  ['fetchEntry: null', '不提供 fetchEntry（离线只读缓存）'],
  ['triggerReactionFx()', 'P72-S8-fix4：轻点立即出现本地反馈（台词/爱心气泡 + base 轻弹）'],
  ['startPatClip(pat)', 'P72-S8-fix4：有独立 pat 素材时用 react 层叠加播放'],
  ['overlayLegacyPat', 'overlay-core 的 overlayLegacyPat：没有独立 pat 素材返回 null（不拿 idle 冒充）'],
  ['ensureReactPlayer()', '第二个 player 只用于 react 层一次性 pat（base 层从不清空）'],
  ['host.listAssets', '原生共享缓存清单来自 GenzaiOverlayHost.listAssets()'],
  ['host.readAsset', '原生共享缓存字节来自 GenzaiOverlayHost.readAsset(id)'],
  ['cachedIdsFromNative', '规划用「原生元数据 sha/size == 公开清单」判定已缓存'],
  ['assetUpdated', '原生补推素材后通过 __genzaiOverlay.assetUpdated() 去抖重读并自动播放'],
  ['sha256HexBytes', 'P72-S8-fix3：自定义校验用纯 JS SHA-256（不依赖 crypto.subtle/import map）'],
  ['function verifyOverlayAsset(entry, bytes)', 'overlay.js 自己的 verifyOverlayAsset（size + 纯 JS SHA-256）'],
  ['verify: verifyOverlayAsset', 'createPetAssetLoader 传入纯 JS verify（不调用 pet-sync 的 noble 动态 import）'],
]) {
  has(overlayJs, needle, label);
}
ok(!/crypto\s*\.\s*subtle/.test(stripJs(overlayJs)) && !/crypto\s*\.\s*subtle/.test(stripJs(overlayCore)), '悬浮页执行代码不依赖 crypto.subtle（http://局域网 非安全上下文可能没有）');
ok(!/@noble|import\s*\(/.test(stripJs(overlayJs)) && !/@noble|import\s*\(/.test(stripJs(overlayCore)), '悬浮页执行代码不依赖 @noble 动态 import/import map');
has(overlayCore, 'export function sha256HexBytes(value)', 'overlay-core 导出纯 JS sha256HexBytes');
// P72-S8-fix3 原生诊断字段（只增不泄密）：推送成功/失败计数、最近短码、悬浮页回报模式。
for (const field of ['"cachePushOk"', '"cachePushFail"', '"lastCacheCode"', '"overlayMode"']) has(bridgeKt, `.put(${field}`, `getStatus 诊断字段 ${field}`);
has(bridgeKt, 'PetOverlayState.pushOk += 1', 'petCacheEnd 成功累计 pushOk');
has(bridgeKt, 'fun bumpPushFail(code: String)', '推送失败累计 pushFail + lastCacheCode');
has(bridgeKt, 'PetOverlayState.lastPushCode = code.take(32)', '诊断只保留短码（≤32 字符）');
ok(!/lastPushCode\s*=\s*[^\n]*id/i.test(bridgeKt), '诊断不记录 entry id/路径/密钥');
ok(!/createPetAssetCache|indexedDB/.test(overlayJs), 'overlay.js 不再依赖 IndexedDB / createPetAssetCache（真机不共享主页面 IDB）');
has(overlayJs, 'setInterval(() => { void tick(); }, TICK_MS)', '本地 tick 500ms');
has(overlayJs, 'TICK_MS = 500', 'tick 间隔常量 500');
has(overlayJs, 'window.__genzaiOverlay', '暴露原生调用入口 __genzaiOverlay');
has(overlayJs, 'tap,\n  suspend,\n  resume,\n  assetUpdated,', '__genzaiOverlay 提供 tap/suspend/resume/assetUpdated');
has(overlayJs, 'basePlayer.release()', 'suspend 释放 base 播放器');
has(overlayJs, 'reactPlayer.release()', 'suspend/结束释放 react 播放器');
// fix4：无缝点击反应架构静态契约。
for (const [needle, label] of [
  ['const baseLayer = document.createElement', 'base 层（常驻当前画面）'],
  ['const reactLayer = document.createElement', 'react 层（上层叠加一次性 pat，淡入淡出）'],
  ['const fxNode = document.createElement', 'fx 层（台词/爱心气泡）'],
  ['function triggerReactionFx()', '即时本地反馈：气泡 + 轻弹'],
  ['target.classList.add(\'is-poked\')', '轻弹 class 加在当前唯一可见层（base 或 react；CSS transform 动画）'],
  ['fxNode.textContent = `${text} ♥`', '台词气泡文本（摸摸～/爱心）'],
  ['function startPatClip(pat)', '上层一次性 pat 播放函数'],
  ['function finishReaction(seq)', 'pat 播完/超时淡出回 base'],
  ['function stopReaction()', '清理 react 层'],
  ['reactLayer.classList.add(\'is-on\')', '首帧就绪后才淡入 react 层'],
  ['reactLayer.classList.remove(\'is-on\', \'is-poked\')', '结束后隐藏 react 层并移除轻弹（整层 hidden 同帧切回 base）'],
  ['reactLayer.classList.add(\'is-loading\')', 'pat 加载中不显示（不盖住 base）'],
  ['if (plan.kind === \'legacy\' && parsed.legacy && !reducedNow())', '减少动态时不播 pat 视频，只保留即时反馈'],
  ['overlayLegacyPat(parsed.legacy, prefForm)', '点击只取同形态独立 pat 条目'],
  ['setTimeout(() => finishReaction(seq), PAT_HOLD_MS)', 'pat 展示时长上限 PAT_HOLD_MS 后淡出'],
  ['if (v && Number(v.readyState) >= 2) reveal(); else fail();', 'pat 视频未就绪时不盲目淡入（不出现黑帧盖住 base）'],
  ['video.addEventListener(\'ended\', () => { if (seq === reactionSeq) finishReaction(seq); }, { once: true })', 'pat 视频 ended 时提前淡出回 base'],
]) has(overlayJs, needle, label);
ok(!/function tap\(\)[\s\S]{0,1600}basePlayer\.show\(/.test(overlayJs.slice(overlayJs.indexOf('function tap()'), overlayJs.indexOf('function assetUpdated()'))), 'tap() 内不调用 basePlayer.show/release（不重建/不清空当前待机画面）');
has(overlayCore, 'export function overlayLegacyPat(legacy, preferredForm = \'\')', 'overlay-core 导出 overlayLegacyPat');
has(overlayCss, '.overlay-layer {', 'CSS：双层舞台 .overlay-layer');
has(overlayCss, '.overlay-react {', 'CSS：react 层默认透明隐藏');
has(overlayCss, '.overlay-react.is-on {', 'CSS：react 层淡入 is-on');
has(overlayCss, '.overlay-base.is-poked,\n.overlay-react.is-poked {', 'CSS：当前唯一可见层（base 或 react）点击轻弹动画');
has(overlayCss, '.overlay-fx {', 'CSS：台词/爱心气泡层');
has(overlayCss, 'body.is-reduced .overlay-base.is-poked', 'CSS：减少动态时停轻弹/气泡动画');
hasNot(overlayHtml, 'overlay-menu', 'index.html 无常驻菜单按钮');
hasNot(overlayJs, '右上角', 'overlay.js 不再引用右上角按钮');
// fix5：任意时刻只显示一个人物（base/react 整层 hidden 同帧互换，绝不叠加；无 pat 只气泡/轻弹）。
for (const [needle, label] of [
  ['reactLayer.hidden = true;\nreactLayer.setAttribute(\'hidden\', \'\');', '初始 react 整层 hidden（不是透明叠在 base 上）'],
  ['function showOnlyReact()', 'showOnlyReact：同一帧只显示 react 的切换函数'],
  ['function showOnlyBase()', 'showOnlyBase：同一帧只显示 base 的切换函数'],
  ['baseLayer.classList.add(\'is-swapped\'); baseLayer.hidden = true; baseLayer.setAttribute(\'hidden\', \'\')', 'showOnlyReact：base 整层 hidden + is-swapped'],
  ['reactLayer.hidden = false; reactLayer.removeAttribute(\'hidden\'); reactLayer.classList.add(\'is-on\')', 'showOnlyReact：react 取消 hidden + is-on'],
  ['reactLayer.classList.remove(\'is-on\', \'is-poked\'); reactLayer.hidden = true; reactLayer.setAttribute(\'hidden\', \'\');', 'showOnlyBase：react 整层 hidden'],
  ['baseLayer.hidden = false; baseLayer.removeAttribute(\'hidden\'); baseLayer.classList.remove(\'is-swapped\')', 'showOnlyBase：base 取消 hidden + is-swapped'],
  ['try { showOnlyReact(); } catch', 'pat 首帧就绪 reveal 时同一帧调用 showOnlyReact()'],
  ['// 同一帧切回 base（react 整层 hidden + base 显示）', 'finishReaction 同一帧切回 base 的注释与实现'],
  ['  showOnlyBase();\n  clearTimeout(patFadeTimer);', 'finishReaction：先同步 showOnlyBase 再延迟释放 react 资源'],
  ['try { showOnlyBase(); reactLayer.classList.remove(\'is-on\', \'is-poked\'); reactLayer.classList.add(\'is-loading\'); } catch', 'startPatClip 预载阶段保持 base 唯一可见、react 整层 hidden'],
  ['const target = baseLayer.hidden ? reactLayer : baseLayer;', '轻弹只作用于当前唯一可见的那一层（base 或 react）'],
]) has(overlayJs, needle, label);
// showOnlyReact / showOnlyBase 必须同步（中间无 await/setTimeout/Promise），保证同一帧互换不留空白帧。
{
  const a = overlayJs.indexOf('function showOnlyReact()');
  const b = overlayJs.indexOf('function showOnlyBase()');
  const c = overlayJs.indexOf('\n}\n', b) + 3;
  const fnReact = overlayJs.slice(a, b);
  const fnBase = overlayJs.slice(b, c);
  ok(a > 0 && b > a && c > b && !/await|setTimeout|Promise|requestAnimationFrame/.test(stripJs(fnReact)), 'showOnlyReact 同步执行（无 await/定时器，同一帧切换）');
  ok(!/await|setTimeout|Promise|requestAnimationFrame/.test(stripJs(fnBase)), 'showOnlyBase 同步执行（无 await/定时器，同一帧切换）');
}
// 任何可见切换都不能出现 base 与 react 同时可见：syncStageVisibility/triggerReactionFx 等不直接移除 react 的 hidden 属性；只有 showOnlyReact 改 hidden。
ok((overlayJs.match(/reactLayer\.hidden = false/g) || []).length === 1, '只有 showOnlyReact 一处会把 react 整层设为可见');
ok((overlayJs.match(/baseLayer\.hidden = false/g) || []).length === 1, '只有 showOnlyBase 一处会把 base 整层重新设为可见');
has(overlayCss, '.overlay-react {\n  z-index: 2;\n  opacity: 0;\n  visibility: hidden;\n}', 'CSS：react 默认 opacity:0/visibility:hidden（无淡入叠影过渡）');
ok(!/\.overlay-react \{[^}]*transition\s*:\s*opacity/.test(overlayCss), 'CSS：react 不再用 opacity transition 交叉淡入（避免两人同时可见的叠影）');
has(overlayCss, '.overlay-base.is-swapped {', 'CSS：base 整层被换出时 visibility hidden');
has(overlayCss, '.overlay-base.is-poked,\n.overlay-react.is-poked {', 'CSS：轻弹作用在当前唯一可见层（base 或 react）');
has(overlayCss, 'body.is-reduced .overlay-react.is-poked', 'CSS：减少动态时停 react 轻弹');
has(overlayJs, 'host.report(JSON.stringify(payload))', '只回报模式/统计/短备注');
has(overlayJs, 'host.getManifest', '清单从宿主 getManifest 读取');
has(overlayCore, 'JSON.parse(rawText)', 'overlay-core 解析宿主给的清单文本');
// ── P72-S8-fix：原生共享缓存静态契约（Kotlin/桥/宿主/主页面同步） ─────────────
for (const method of ['petCacheBegin', 'petCacheChunk', 'petCacheEnd', 'petCacheAbort', 'petCacheList', 'petCacheClear']) {
  ok(new RegExp(`@JavascriptInterface\\s+fun ${method}\\(`).test(bridgeKt), `主桥有 @JavascriptInterface ${method}()`);
}
for (const method of ['listAssets', 'readAsset', 'deleteAsset']) {
  ok(new RegExp(`@JavascriptInterface\\s+fun ${method}\\(`).test(serviceKt), `GenzaiOverlayHost 有 @JavascriptInterface ${method}()`);
}
ok(/fun onAssetsUpdated\(\)/.test(serviceKt) && /__genzaiOverlay\.assetUpdated\(\)/.test(serviceKt), '服务在原生缓存更新后通知悬浮页 assetUpdated');
has(bridgeKt, 'PetOverlayAssets.begin(app, id, mime, size)', '桥写原生缓存走 PetOverlayAssets.begin');
has(bridgeKt, 'PetOverlayAssets.end(app)', '桥写原生缓存走 PetOverlayAssets.end');
has(bridgeKt, 'PetOverlayService.instance?.onAssetsUpdated()', 'petCacheEnd 成功后通知运行中的悬浮服务');
has(bridgeKt, 'PetOverlayAssets.pruneNotInManifest(app)', '新公开清单写入后清掉清单外旧原生素材');
ok(/petCacheBegin[\s\S]{0,220}sourceOk\(\)/.test(bridgeKt) && /petCacheChunk[\s\S]{0,220}sourceOk\(\)/.test(bridgeKt), '原生缓存写方法校验来源是网关页面');
has(serviceKt, 'PetOverlayAssets.list(applicationContext).toString()', '宿主 listAssets 读原生缓存元数据');
has(serviceKt, 'PetOverlayAssets.readBase64(applicationContext, id)', '宿主 readAsset 读原生缓存 base64 字节');
// PetOverlayAssets.kt：id 白名单/大小上限/总量上限/公开清单核对/sha256/原子写/临时文件清理。
for (const [needle, label] of [
  ['object PetOverlayAssets', '原生共享缓存对象'],
  ['Regex("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$")', 'entry id 白名单正则（仅字母数字 . _ -，≤80）'],
  ['!id.contains("..")', '拒绝 id 含 ..（防路径穿越）'],
  ['MAX_ASSET_BYTES = 2 * 1024 * 1024', '单条上限 2MB'],
  ['MAX_TOTAL_BYTES = 96L * 1024 * 1024', '总量上限 96MB（同 S7 缓存预算）'],
  ['MAX_ENTRIES = 240', '条数上限 240'],
  ['filesDir, "pet-overlay"', '原生缓存在 filesDir/pet-overlay'],
  ['File(d, "$id.bin")', '字节文件 <id>.bin'],
  ['File(d, "$id.json")', '元数据 <id>.json'],
  ['File(d, ".$id.part")', '上传临时文件 .<id>.part'],
  ['MessageDigest.getInstance("SHA-256")', '原生 end 计算 sha256'],
  ['manifestEntry(context, id)', '只接受公开清单里声明的条目'],
  ['PET_CACHE_NOT_IN_MANIFEST', 'begin 拒绝清单外条目'],
  ['PET_CACHE_NOT_PUBLIC', 'end 拒绝与公开清单 id/mime/size/sha256 不一致的字节'],
  ['StandardCopyOption.ATOMIC_MOVE', '通过校验的临时文件原子 rename 为正式文件'],
  ['writeAtomic(metaFile(d, id)', '元数据原子写'],
  ['cancelUploadLocked()', '失败/取消清理临时文件'],
  ['private fun error(code: String)', '错误只回短码'],
  ['PET_CACHE_FULL', '总量/条数上限拒绝'],
  ['fun readBase64(context: Context, id: String?): String', 'readBase64 供悬浮宿主读'],
  ['fun list(context: Context): JSONObject', 'list 供悬浮宿主列元数据'],
  ['fun clear(context: Context): Boolean', 'clear 供清理'],
  ['fun pruneNotInManifest(context: Context)', 'pruneNotInManifest 清新清单外旧条目'],
  ['fun delete(context: Context, id: String?): Boolean', 'delete 删坏缓存条目'],
]) has(assetsKt, needle, label);
ok(/\.use \{ it\.readBytes\(\) \}|readBytes\(\)/.test(assetsKt) && /Base64\.encodeToString\(bin\.readBytes\(\), Base64\.NO_WRAP\)/.test(assetsKt), '宿主读原生字节以 base64 返回（≤2MB 校验）');
has(assetsKt, 'if (!validId(id)) return ""', 'readBase64 先过 id 白名单');
ok(!/password|token|sessionKey|deviceKey/i.test(stripKt(assetsKt)), 'PetOverlayAssets 不涉及口令/token/会话密钥');
// 主页面：只在新壳方法存在时推原始字节；已缓存也补推；下载成功也推；清缓存同步清原生；toggle 成功再推一次。
const charPet = read('plugins/dsh-genzai-sim-agi/mobile/pages/character-pet.js');
for (const [needle, label] of [
  ["from '../pet-native-cache-sync.js'", '角色页 import 原生缓存同步模块'],
  ['scheduleNativeCacheSync(', '角色页调度原生缓存同步'],
  ['computeNativePushPlan({ legacyManifest, motionManifest, cachedIds, nativeAssets })', '角色页按公开清单+原生清单计算补推计划'],
  ['pushPetAssetToNative(bridge, item.entry, got.bytes)', '角色页把 loader 已校验字节推给原生'],
  ['await clearNativeAssets(readBridge())', '清缓存同时清原生共享缓存'],
  ['if (want) scheduleNativeCacheSync(', '打开悬浮后立刻补推原生缓存'],
]) has(charPet, needle, label);
for (const [needle, label] of [
  ['nativeCacheBridge(bridge)', '同步模块检查桥有 petCacheBegin/Chunk/End 才启用（旧壳/浏览器跳过）'],
  ["invokeNativeBridge(bridge, 'petCacheBegin', id, mime, raw.length)", '分块协议 begin(id,mime,size)'],
  ["invokeNativeBridge(bridge, 'petCacheChunk', bytesToBase64(chunk))", '分块协议 chunk(base64)'],
  ["invokeNativeBridge(bridge, 'petCacheEnd')", '分块协议 end()'],
  ["invokeNativeBridge(bridge, 'petCacheAbort')", '失败/异常 abort()'],
  ['NATIVE_CACHE_CHUNK_BYTES = 48 * 1024', '分块 48KB 原始字节'],
  ['NATIVE_CACHE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/', 'JS 侧同口径 id 白名单'],
  ['if (entry.sha256 && sha && sha !== String(entry.sha256).toLowerCase()) return { ok: false, code: \'PET_NATIVE_CACHE_SHA\' }', 'JS 侧核对原生 end 返回的 sha256 与清单一致'],
  ['if (isFreshInNative(native[entry.id], entry)) return;', '原生已是最新（size+sha256 一致）则跳过重推'],
]) has(syncModuleJs, needle, label);
ok(!/password|token|session|pair|genzai-mobile/i.test(syncModuleJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')), '同步模块不传 token/会话/配对数据（注释除外）');
// 执行代码里不得出现网络/密钥/主桥对象（注释里说明「不做什么」不算）：去掉 JS 注释后再查。
const pageCode = `${stripJs(overlayJs)}\n${stripJs(overlayCore)}`;
const overlayHtmlCode = overlayHtml.replace(/<!--[\s\S]*?-->/g, '');
for (const [re, label] of [
  [/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts/, '网络 API'],
  [/https?:\/\//, '外链 URL'],
  [/GenzaiPetBridge|GenzaiShell/, '主桥对象名'],
  [/localStorage|sessionStorage|document\.cookie/, '浏览器本地存储/ cookie'],
  [/\beval\s*\(|new Function\b/, 'eval/new Function'],
  [/['"]genzai-mobile['"]|app\.js|db\.js|client-core|owner\.js|vendor\/noble|pair=/, '聊天/配对/加密模块引用'],
  [/indexedDB|createPetAssetCache/, 'IndexedDB/主页面 IDB 缓存依赖'],
]) {
  ok(!re.test(pageCode), `悬浮页执行代码不出现：${label}`);
  ok(!re.test(overlayHtmlCode), `悬浮页 HTML 不出现：${label}`);
}
// 悬浮页直接 import 只有这 3 个本地模块（不再 import pet-cache/IndexedDB；overlay-core 再 import pet-motion）。
const overlayImports = [...overlayJs.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]).sort();
eq(JSON.stringify(overlayImports), JSON.stringify(['./overlay-core.js', './pet-asset-loader.js', './pet-player.js']), 'overlay.js 只 import 3 个本地运行时模块（无 pet-cache）');
const coreImports = [...overlayCore.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
eq(JSON.stringify(coreImports), JSON.stringify(['./pet-motion.js']), 'overlay-core.js 只 import pet-motion.js');
// S7 页面只增可选推送（旧桥没有这些方法时跳过）。
ok(/pushNativeOptional\('setPetAssets'|pushNativeOptional\('reportCacheStats'|pushNativeOptional\('setPreferences'/.test(charPet), 'S7 角色页可选推送公开清单/统计/偏好');
ok(/typeof bridge\[method\] !== 'function'/.test(charPet), 'S7 可选推送前检查方法存在（旧壳/浏览器跳过）');
has(charPet, 'getStatus', 'S7 仍调用 getStatus');
has(charPet, 'setOverlayEnabled', 'S7 仍调用 setOverlayEnabled');

// ════════════════════════════════════════════════════════════════════════
// 2. overlay-core 纯逻辑 + 共享缓存（S3/S7 合成夹具 motion-mobile-pack）
// ════════════════════════════════════════════════════════════════════════
const T0 = 1_800_000_000_000;
// 偏好归一化
{
  const d = normalizeOverlayPrefs(null);
  eq(JSON.stringify(d), JSON.stringify({ size: 'm', reduceMotion: false, autoActivity: true }), '偏好默认 m/false/true');
  const p = normalizeOverlayPrefs({ size: 'l', reduceMotion: true, autoActivity: false, extra: 'x' });
  eq(JSON.stringify(p), JSON.stringify({ size: 'l', reduceMotion: true, autoActivity: false }), '偏好白名单字段生效');
  eq(normalizeOverlayPrefs({ size: 'huge', reduceMotion: 'yes', autoActivity: 0 }).size, 'm', '坏大小回落 m');
  eq(normalizeOverlayPrefs({ reduceMotion: 'yes' }).reduceMotion, false, 'reduceMotion 只认 true');
  eq(normalizeOverlayPrefs({ autoActivity: 0 }).autoActivity, true, 'autoActivity 只有 false 才关');
  eq(normalizeOverlayPrefs({ size: 's' }).size, 's', '小号 s 保留');
}
// 清单解析
{
  eq(parseOverlayManifest('').code, 'PET_OVERLAY_NO_MANIFEST', '空清单 → NO_MANIFEST');
  eq(parseOverlayManifest('not json').code, 'PET_OVERLAY_BAD_MANIFEST', '坏 JSON → BAD_MANIFEST');
  eq(parseOverlayManifest('{}').ok, false, '空对象 → 不 ok');
  eq(parseOverlayManifest('{"motion":{"version":"x"}}').motion, null, '坏 motion 清单被拒');
}

// 夹具：动作图公开清单 + 旧帧包最小形态（PNG 字节来自夹具锚点，不是真成片）。
const fixturePlan = planMotionAssetPack(FIXTURE_PACK);
ok(fixturePlan.ok === true, '夹具 pack 构建计划通过', JSON.stringify(fixturePlan.issues || []).slice(0, 300));
const publicMotion = publicPetMotionManifest(fixturePlan.manifest);
const idlePng = fs.readFileSync(path.join(FIXTURE_PACK, 'anchors', 'idle.png'));
const wavePng = fs.readFileSync(path.join(FIXTURE_PACK, 'anchors', 'wave.png'));
const LEGACY_VERSION = 'pet-v1-s8test';
const legacyManifest = {
  schema: 1, id: 'genzai-pet-assets', version: LEGACY_VERSION,
  forms: {
    pro: { label: '少女版', render: 'frames', default: 'pro-idle', preview: 'pro-idle', actions: { idle: 'pro-idle', pat: 'pro-pat' } },
    flash: { label: 'Q版', render: 'frames', default: 'flash-idle', preview: 'flash-idle', actions: { idle: 'flash-idle' } },
  },
  entries: [
    { id: 'pro-idle', form: 'pro', kind: 'image', mime: 'image/png', bytes: idlePng.length, sha256: sha256(idlePng), action: 'idle' },
    { id: 'pro-pat', form: 'pro', kind: 'image', mime: 'image/png', bytes: wavePng.length, sha256: sha256(wavePng), action: 'pat' },
    { id: 'flash-idle', form: 'flash', kind: 'image', mime: 'image/png', bytes: idlePng.length, sha256: sha256(idlePng), action: 'idle' },
  ],
};
const manifestText = JSON.stringify({ legacy: legacyManifest, motion: publicMotion });
// P72-S8-fix3：纯 JS SHA-256（悬浮页校验用）对照 Node crypto 已知向量/夹具字节。
{
  eq(sha256HexBytes(new Uint8Array(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'fix3 纯 JS SHA-256：空串向量');
  eq(sha256HexBytes(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'fix3 纯 JS SHA-256：abc 向量');
  eq(sha256HexBytes(new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')), '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1', 'fix3 纯 JS SHA-256：56 字节多块向量');
  eq(sha256HexBytes(wavePng), sha256(wavePng), 'fix3 纯 JS SHA-256 与 Node crypto 对 PNG 夹具（wave）一致');
  eq(sha256HexBytes(idlePng), sha256(idlePng), 'fix3 纯 JS SHA-256 与 Node crypto 对 PNG 夹具（idle）一致');
  eq(sha256HexBytes(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]).subarray(2, 6)), sha256(Buffer.from([2, 3, 4, 5])), 'fix3 纯 JS SHA-256：subarray 视图一致');
  eq(sha256HexBytes(null), '', 'fix3 纯 JS SHA-256：非字节输入返回空串');
}
{
  const parsed = parseOverlayManifest(manifestText);
  ok(parsed.ok === true && parsed.motion && parsed.legacy, '公开清单文本解析通过（motion+legacy）');
  const tamperedMotion = { ...publicMotion, entries: publicMotion.entries.slice(1) };
  const bad = parseOverlayManifest(JSON.stringify({ legacy: legacyManifest, motion: tamperedMotion }));
  ok(bad.motion === null && bad.motionError.length > 0 && bad.ok === true && bad.legacy, '缺条目的 motion 被拒但 legacy 仍可用');
  ok(!JSON.stringify(publicMotion).includes('"file"'), '公开动作图清单不含内部 file 路径');
  eq(overlayLegacyForm(parsed.legacy), 'pro', '旧帧包默认优先 pro');
  eq(overlayLegacyForm({ forms: { whale: {} } }), 'whale', '只有 whale 时选 whale');
  eq(overlayLegacyForm({ forms: {} }), '', '无形态返回空');
  const idleReq = overlayLegacyRequest(parsed.legacy, 'idle');
  eq(JSON.stringify(idleReq), JSON.stringify({ form: 'pro', assetId: 'pro-idle', idleAssetId: 'pro-idle' }), '旧帧包待机请求 pro-idle');
  const patReq = overlayLegacyRequest(parsed.legacy, 'pat');
  eq(patReq.assetId, 'pro-pat', '旧帧包被摸请求 pro-pat');
  eq(overlayLegacyRequest(parsed.legacy, 'unknown-action').assetId, 'pro-idle', '未知动作回落待机');
  eq(overlayLegacyRequest({ ...legacyManifest, entries: [] }, 'idle'), null, '没有可用条目返回 null');
}

// 共享内存缓存（与 IndexedDB 后端同接口/同键/同 sha256 校验）。
function makeCache() {
  const backend = createMemoryPetCacheBackend();
  const cache = createPetAssetCache({ backend });
  const loader = createPetAssetLoader({ cache, fetchEntry: null, now: () => T0 });
  return { backend, cache, loader };
}
const bytesByRel = new Map();
for (const file of fixturePlan.files) bytesByRel.set(file.rel, new Uint8Array(file.data));
const fileByEntryId = new Map();
for (const entry of fixturePlan.manifest.entries) fileByEntryId.set(entry.id, entry.file);
function motionBytes(entryId) {
  const rel = fileByEntryId.get(entryId);
  const bytes = bytesByRel.get(rel);
  if (!bytes) throw new Error(`夹具缺条目字节：${entryId}`);
  return bytes;
}
async function putMotion(cache, manifest) {
  let at = T0;
  for (const entry of manifest.entries) {
    const bytes = motionBytes(entry.id);
    const put = await cache.put({
      key: petAssetCacheKey(manifest.id, manifest.version, entry.id),
      packId: manifest.id, version: manifest.version, entryId: entry.id, mime: entry.mime, bytes, at: (at += 1),
    });
    ok(put === true, `共享缓存写入动作图条目 ${entry.id}`);
  }
}
async function putLegacy(cache, manifest, entryId, bytes) {
  return cache.put({
    key: petAssetCacheKey(manifest.id, manifest.version, entryId),
    packId: manifest.id, version: manifest.version, entryId, mime: 'image/png', bytes: new Uint8Array(bytes), at: T0,
  });
}

// 场景 A：共享缓存里已有完整动作图素材（全部经 sha256 校验）→ motion 模式本地动。
{
  const { cache, loader } = makeCache();
  await putMotion(cache, publicMotion);
  const cached = new Set();
  for (const entry of publicMotion.entries) {
    if (await loader.isCached(entry, publicMotion)) cached.add(entry.id);
  }
  eq(cached.size, publicMotion.entries.length, '缓存校验后所有动作图条目都可用');
  const parsed = parseOverlayManifest(manifestText);
  const plan = planOverlayMode({
    manifest: parsed, prefs: { size: 'm', reduceMotion: false, autoActivity: true },
    hasEntry: (entry) => cached.has(entry.id), now: () => T0, seed: 20261217,
  });
  eq(plan.kind, 'motion', '缓存齐全 → 走动作图本地引擎');
  ok(plan.built && plan.built.ok === true && plan.built.engine, 'buildLocalMotionEngine 成功');
  ok(Array.isArray(plan.built.availablePoses) && plan.built.availablePoses.includes('idle'), '可用姿势含 idle');
  const state = motionStateFor(plan, publicMotion.graphRev);
  ok(state && typeof state.poseId === 'string' && state.poseId.length > 0, 'motionStateFor 产出 poseId');
  eq(state.form, plan.built.form, 'state.form 与本地引擎形态一致');
  eq(state.graphRev, publicMotion.graphRev, 'state.graphRev 取公开清单 graphRev');
  eq(motionStateFor({ kind: 'placeholder' }), null, '非 motion 规划没有 state');
  // 减少动态 → 只选静态锚点（不选 video loop），且带 reduced 标记。
  const reducedCandidates = motionPlaybackCandidates(state, publicMotion, { reducedMotion: true });
  ok(reducedCandidates.length >= 1 && reducedCandidates.every((c) => c.reduced === true && c.loop === false), '减少动态候选全是静态（loop=false, reduced=true）');
  ok(reducedCandidates.every((c) => !String(c.entryId).includes('loop')), '减少动态不选 loop 视频条目');
  const normalCandidates = motionPlaybackCandidates(state, publicMotion, { reducedMotion: false });
  ok(normalCandidates.length >= 1 && normalCandidates[0].source === 'motion', '正常动态首选动作图素材');
  // tick 不抛，状态保持可用。
  let tickOk = true;
  try { plan.built.engine.tick(T0 + 600); plan.built.engine.tick(T0 + 1200); } catch { tickOk = false; }
  ok(tickOk, '本地动作图引擎 tick 正常');
  // 轻点：夹具图没有 pat 姿势/touch 路线（只有 greet-wave），诚实回落轻晃；不假装有被摸素材。
  const realTap = tapOverlay({ plan, now: T0 + 50 });
  eq(realTap.kind, 'nudge', '夹具无 pat 素材时轻点 → 诚实轻晃（不假装）');
  ok(realTap.reaction && realTap.reaction.ok === false, '轻点反应回报 ok:false');
  // 有 pat 路线时：走本地 localTapReaction（不联网）。
  let startedRoute = '';
  const fakeEngine = {
    availableRoutes: () => [{ id: 'pat-thanks', label: '摸摸', tags: ['overlay-touch'] }, { id: 'greet-wave', label: '招呼', tags: ['greet'] }],
    startRoute: (id) => { startedRoute = id; return { ok: true }; },
  };
  const mockedTap = tapOverlay({ plan, now: T0 + 60, engineOverride: fakeEngine });
  eq(mockedTap.kind, 'motion', '有 touch 路线时轻点 → 本地路线');
  eq(mockedTap.reaction.id, 'pat-thanks', '优先带 overlay-touch 标签的路线 pat-thanks');
  eq(startedRoute, 'pat-thanks', 'engine.startRoute 被调用');
  ok(overlayNoteFor(plan).includes('手机本地'), '动作图模式备注标「手机本地」');
  // 变更后的动作图缓存被 loader 正确复用（再次 isCached 不抛）。
  ok(await loader.isCached(publicMotion.entries[0], publicMotion), '共享缓存可被 loader 再次校验');
}

// 场景 B：只有旧帧包待机（无动作图缓存）→ legacy 模式；被摸 → legacy-pat。
{
  const { cache, loader } = makeCache();
  const parsed = parseOverlayManifest(manifestText);
  const emptyCached = new Set();
  for (const entry of publicMotion.entries) { if (await loader.isCached(entry, publicMotion)) emptyCached.add(entry.id); }
  const emptyPlan = planOverlayMode({ manifest: parsed, prefs: { size: 'm' }, hasEntry: (e) => emptyCached.has(e.id), now: () => T0 });
  eq(emptyPlan.kind, 'placeholder', '没有任何缓存 → placeholder');
  eq(emptyPlan.reason, 'PET_OVERLAY_NO_CACHED', '占位原因 NO_CACHED');
  ok(overlayNoteFor(emptyPlan).includes('回 App'), '占位备注提示回 App 的桌宠页保存');
  eq(OVERLAY_PLACEHOLDER_NOTE, overlayNoteFor(null), '占位备注常量一致');
  await putLegacy(cache, legacyManifest, 'pro-idle', idlePng);
  await putLegacy(cache, legacyManifest, 'pro-pat', wavePng);
  const legacyCached = new Set();
  for (const entry of legacyManifest.entries.filter((e) => e.form === 'pro')) {
    if (await loader.isCached(entry, legacyManifest)) legacyCached.add(entry.id);
  }
  ok(legacyCached.has('pro-idle') && legacyCached.has('pro-pat'), '旧帧包待机/被摸缓存校验通过');
  const legacyPlan = planOverlayMode({ manifest: parsed, prefs: { size: 'm' }, hasEntry: (e) => legacyCached.has(e.id), now: () => T0 });
  eq(legacyPlan.kind, 'legacy', '仅有旧帧包待机缓存 → legacy 模式');
  eq(legacyPlan.request.assetId, 'pro-idle', 'legacy 播放 pro-idle');
  const tap = tapOverlay({ plan: legacyPlan, now: T0 });
  eq(tap.kind, 'legacy-pat', '旧帧包轻点 → 被摸条目');
  eq(tap.request.assetId, 'pro-pat', '被摸播放 pro-pat');
  ok(overlayNoteFor(legacyPlan).includes('手机本地'), '旧帧包模式备注标「手机本地」');
}

// 场景 C：缓存被篡改 → 校验不通过、不算已缓存，不播放坏字节（诚实占位/不使用）。
{
  const { cache, loader } = makeCache();
  const entry = legacyManifest.entries[0];
  await cache.put({
    key: petAssetCacheKey('genzai-pet-assets', LEGACY_VERSION, 'pro-idle'),
    packId: 'genzai-pet-assets', version: LEGACY_VERSION, entryId: 'pro-idle', mime: 'image/png',
    bytes: new Uint8Array(idlePng.length).fill(7), at: T0,
  });
  eq(await loader.isCached(entry, legacyManifest), false, '坏 sha 的缓存不算已缓存');
  eq(await cache.get(petAssetCacheKey('genzai-pet-assets', LEGACY_VERSION, 'pro-idle')), null, '坏缓存被 loader 删除');
  const parsed = parseOverlayManifest(JSON.stringify({ legacy: legacyManifest }));
  const plan = planOverlayMode({ manifest: parsed, prefs: { size: 'm' }, hasEntry: () => false, now: () => T0 });
  eq(plan.kind, 'placeholder', '只有坏缓存 → 占位，不假装在动');
  // 坏清单/无清单
  const noManifest = planOverlayMode({ manifest: '', prefs: {}, hasEntry: () => true, now: () => T0 });
  eq(noManifest.kind, 'placeholder', '空清单 → 占位');
  eq(noManifest.reason, 'PET_OVERLAY_NO_MANIFEST', '空清单原因 NO_MANIFEST');
  eq(planOverlayMode({ manifest: '{"motion":{"version":"bad"}}', prefs: {}, hasEntry: () => true }).kind, 'placeholder', '坏 motion 清单 → 占位');
}

// 场景 D：只有部分动作图素材（仅 idle 锚点）→ 本地引擎按已缓存子图裁剪或回退；不抛异常。
{
  const { cache, loader } = makeCache();
  const idleEntry = publicMotion.entries.find((e) => e.id === 'anchor-idle');
  ok(Boolean(idleEntry), '公开清单含 anchor-idle');
  const bytes = motionBytes('anchor-idle');
  await cache.put({ key: petAssetCacheKey(publicMotion.id, publicMotion.version, 'anchor-idle'), packId: publicMotion.id, version: publicMotion.version, entryId: 'anchor-idle', mime: idleEntry.mime, bytes, at: T0 });
  const cached = new Set();
  for (const entry of publicMotion.entries) { if (await loader.isCached(entry, publicMotion)) cached.add(entry.id); }
  eq(cached.size, 1, '仅 idle 锚点通过校验');
  let threw = false;
  let plan = null;
  try {
    plan = planOverlayMode({ manifest: parseOverlayManifest(JSON.stringify({ motion: publicMotion, legacy: legacyManifest })), prefs: {}, hasEntry: (e) => cached.has(e.id), now: () => T0 });
  } catch { threw = true; }
  ok(threw === false, '部分缓存规划不抛异常');
  ok(plan && ['motion', 'legacy', 'placeholder'].includes(plan.kind), '部分缓存得到明确模式');
  if (plan.kind === 'motion') ok(plan.built.availableEdges.length <= 4, '裁剪后仍只含已缓存素材能走的边');
  ok(plan.kind !== 'legacy' || cached.has('pro-idle') === false, '没有旧帧缓存时不会假装 legacy');
}

// ════════════════════════════════════════════════════════════════════════
// 3. overlay.js 运行时冒烟（Node 假 DOM + 内存 IndexedDB；仍用合成夹具，不是真机/不是真 WebView）
// ════════════════════════════════════════════════════════════════════════
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
class FakeClassList {
  constructor(owner) { this.owner = owner; this.set = new Set(); }
  add(...names) { for (const n of names) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  toggle(name, force) { const on = force === undefined ? !this.set.has(name) : Boolean(force); if (on) this.set.add(name); else this.set.delete(name); return on; }
  contains(name) { return this.set.has(name); }
}
class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = '';
    this.id = '';
    this.textContent = '';
    this.hidden = false;
    this.attrs = {};
    this.children = [];
    this.listeners = {};
    this.classList = new FakeClassList(this);
    this.style = {
      _map: {},
      visibility: '',
      display: '',
      setProperty(name, value) {
        this._map[name] = String(value);
        this.attrs[name] = String(value);
        if (name === 'display') this.display = String(value);
        if (name === 'visibility') this.visibility = String(value);
      },
      removeProperty(name) {
        delete this._map[name];
        delete this.attrs[name];
        if (name === 'display') this.display = '';
        if (name === 'visibility') this.visibility = '';
      },
    };
    this.readyState = 4;
    this.paused = true;
    this.muted = false;
    this.playsInline = false;
    this.loop = false;
    this.error = null;
    this.src = '';
  }
  get firstChild() { return this.children[0] || null; }
  append(...nodes) { for (const node of nodes) if (node) this.children.push(node); }
  removeChild(node) { const i = this.children.indexOf(node); if (i >= 0) this.children.splice(i, 1); return node; }
  setAttribute(key, value) { this.attrs[key] = String(value); if (key === 'id') this.id = String(value); }
  removeAttribute(key) { delete this.attrs[key]; if (key === 'src') this.src = ''; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  load() {}
  pause() { this.paused = true; }
  play() {
    this.paused = false;
    // 模拟真机 <video> 首帧可播事件：react 层 pat 视频依赖 playing/loadeddata 才淡入。
    try {
      const listeners = (this.listeners && this.listeners.playing) || [];
      if (listeners.length) queueMicrotask(() => { for (const fn of listeners.slice()) { try { fn(); } catch { /* ignore */ } } });
    } catch { /* ignore */ }
    return Promise.resolve();
  }
  get offsetWidth() { return 96; }
}
function createFakeIndexedDB(initialRecords = []) {
  const stores = new Map();
  const seed = new Map();
  for (const rec of initialRecords) seed.set(String(rec.key), rec);
  stores.set('assets', seed);
  const db = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore: (name) => { if (!stores.has(name)) stores.set(name, new Map()); return {}; },
    transaction: (name) => {
      const map = stores.get(name) || new Map();
      stores.set(name, map);
      const tx = {};
      const complete = () => { queueMicrotask(() => { if (typeof tx.oncomplete === 'function') tx.oncomplete(); }); };
      const mkReq = (fn) => {
        const r = {};
        queueMicrotask(() => { try { r.result = fn(); if (typeof r.onsuccess === 'function') r.onsuccess(); } catch (error) { r.error = error; if (typeof r.onerror === 'function') r.onerror(); } });
        return r;
      };
      const store = {
        get: (key) => mkReq(() => map.get(String(key))),
        put: (rec) => { map.set(String(rec.key), rec); complete(); return {}; },
        delete: (key) => { map.delete(String(key)); complete(); return {}; },
        clear: () => { map.clear(); complete(); return {}; },
        openCursor: () => {
          const rows = [...map.values()];
          let index = 0;
          const cursor = {};
          const step = () => {
            if (index >= rows.length) { cursor.result = null; queueMicrotask(() => { if (typeof cursor.onsuccess === 'function') cursor.onsuccess(); }); return; }
            cursor.result = { value: rows[index++], continue: () => queueMicrotask(step) };
            queueMicrotask(() => { if (typeof cursor.onsuccess === 'function') cursor.onsuccess(); });
          };
          step();
          return cursor;
        },
      };
      tx.objectStore = () => store;
      return tx;
    },
  };
  return {
    open: () => {
      const request = {};
      queueMicrotask(() => {
        request.result = db;
        if (typeof request.onupgradeneeded === 'function' && !stores.has('assets')) request.onupgradeneeded();
        if (typeof request.onsuccess === 'function') request.onsuccess();
      });
      return request;
    },
  };
}

async function runOverlayRuntimeSmoke({ label, manifestHostText, prefsHost, seedRecords }) {
  const stageHost = new FakeElement('div');
  const badge = new FakeElement('span');
  const body = new FakeElement('body');
  const docListeners = {};
  globalThis.document = {
    body,
    documentElement: new FakeElement('html'),
    hidden: false,
    getElementById: (id) => (id === 'stage-host' ? stageHost : null), // fix2：overlay 已无 badge 节点
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); },
  };
  const winListeners = {};
  globalThis.window = {
    location: { reload: () => {} },
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
  };
  globalThis.matchMedia = () => ({ matches: false });
  const reports = [];
  globalThis.GenzaiOverlayHost = {
    getManifest: () => manifestHostText,
    getPreferences: () => JSON.stringify(prefsHost),
    report: (json) => { reports.push(JSON.parse(json)); },
  };
  globalThis.indexedDB = createFakeIndexedDB(seedRecords);
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = () => { networkCalls += 1; return Promise.reject(new Error('overlay page must not call fetch')); };
  try {
    await import(`../android/app/src/main/assets/overlay/overlay.js?smoke=${encodeURIComponent(label)}`);
    await sleep(260);
    return { reports, stageHost, badge, body, networkCalls: () => networkCalls, api: globalThis.window.__genzaiOverlay };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 假原生共享缓存：模拟 filesDir/pet-overlay/assets（主页面经桥写入；悬浮页经 GenzaiOverlayHost 只读）。
function createFakeNativeStore() {
  const files = new Map(); // id -> {id, mime, bytes: Uint8Array, sha256, size, at}
  const hash = (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  const store = {
    files,
    put(id, mime, bytes) {
      const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      files.set(String(id), { id: String(id), mime: String(mime), bytes: raw, size: raw.length, sha256: hash(raw), at: Date.now() });
    },
    remove(id) { return files.delete(String(id)); },
    listAssetsJson() {
      const assets = {};
      for (const [id, f] of files) assets[id] = { id, mime: f.mime, size: f.size, sha256: f.sha256, at: f.at };
      return JSON.stringify({ ok: true, assets });
    },
    readAsset(id) {
      const f = files.get(String(id));
      return f ? Buffer.from(f.bytes).toString('base64') : '';
    },
    deleteAsset(id) { return files.delete(String(id)); },
  };
  return store;
}

async function runOverlayNativeSmoke({ label, manifestHostText, prefsHost, seedAssets = [], store: sharedStore = null }) {
  const stageHost = new FakeElement('div');
  const body = new FakeElement('body');
  const docListeners = {};
  globalThis.document = {
    body,
    documentElement: new FakeElement('html'),
    hidden: false,
    getElementById: (id) => (id === 'stage-host' ? stageHost : null), // fix2：overlay 已无 badge 节点
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); },
  };
  const winListeners = {};
  globalThis.window = {
    location: { reload: () => {} },
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
  };
  globalThis.matchMedia = () => ({ matches: false });
  const reports = [];
  const store = sharedStore || createFakeNativeStore();
  for (const item of seedAssets) store.put(item.id, item.mime, item.bytes);
  let listCalls = 0;
  let readCalls = 0;
  globalThis.GenzaiOverlayHost = {
    getManifest: () => manifestHostText,
    getPreferences: () => JSON.stringify(prefsHost),
    report: (json) => { reports.push(JSON.parse(json)); },
    listAssets: () => { listCalls += 1; return store.listAssetsJson(); },
    readAsset: (id) => { readCalls += 1; return store.readAsset(id); },
    deleteAsset: (id) => store.deleteAsset(id),
  };
  // P72-S8-fix：悬浮页不应再依赖 IndexedDB（真机主页面/悬浮页不共享）。设成 undefined 让任何残留引用直接失败。
  globalThis.indexedDB = undefined;
  const originalFetch = globalThis.fetch;
  // P72-S8-fix3：模拟真机 http://局域网IP 的**非安全上下文**：crypto.subtle 不存在（crypto 对象还在但没有 subtle）。
  // 旧实现依赖 pet-sync.sha256Hex → crypto.subtle 或 @noble 动态 import（悬浮页无 import map）→ 校验抛错 → 删缓存 → 只剩占位泡。
  const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  let cryptoOverridden = false;
  try {
    Object.defineProperty(globalThis, 'crypto', { value: { subtle: undefined }, configurable: true, writable: true });
    cryptoOverridden = true;
  } catch { /* 若运行环境不允许覆盖则照常（静态断言仍保证 overlay 不调用 crypto.subtle） */ }
  let networkCalls = 0;
  globalThis.fetch = () => { networkCalls += 1; return Promise.reject(new Error('overlay page must not call fetch')); };
  try {
    await import(`../android/app/src/main/assets/overlay/overlay.js?native-smoke=${encodeURIComponent(label)}`);
    await sleep(260);
    return {
      reports, stageHost, body, store, networkCalls: () => networkCalls, cryptoOverridden,
      counts: () => ({ listCalls, readCalls }), api: globalThis.window.__genzaiOverlay,
    };
  } finally {
    globalThis.fetch = originalFetch;
    if (cryptoOverridden && originalCryptoDescriptor) {
      try { Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor); } catch { /* ignore */ }
    }
  }
}

// P72-S8-fix2 测试辅助：遍历假 DOM 节点 / 找占位节点 / 找当前可见层。
function walkFakeNodes(root, out = []) {
  const kids = root && root.children ? root.children : [];
  for (let i = 0; i < kids.length; i += 1) { out.push(kids[i]); walkFakeNodes(kids[i], out); }
  return out;
}
function placeholderNodesIn(root) {
  return walkFakeNodes(root).filter((n) => String(n.className || '').split(/\s+/).includes('pet-player-placeholder'));
}
function layerNodesIn(root) {
  return walkFakeNodes(root).filter((n) => String(n.className || '').split(/\s+/).some((c) => ['pet-player-video', 'pet-player-img', 'pet-player-whale', 'pet-player-placeholder'].includes(c)));
}
function visibleLayersIn(root) {
  // fix5：整层 hidden（hidden 属性/属性字符串）时不渲染其内部任何媒体；用于断言任意时刻可见人物层数 ≤1。
  const out = [];
  const visit = (node) => {
    if (!node || node.hidden === true) return;
    const cls = String(node.className || '').split(/\s+/);
    if (cls.some((c) => ['pet-player-video', 'pet-player-img', 'pet-player-whale', 'pet-player-placeholder'].includes(c))
      && node.style.visibility !== 'hidden' && node.style.display !== 'none' && node.attrs?.hidden !== '') out.push(node);
    for (const kid of (node.children || [])) visit(kid);
  };
  visit(root);
  return out;
}
function isHiddenByInsurance(node) {
  return node.hidden === true && node.attrs && node.attrs.hidden === '' && node.style && node.style.visibility === 'hidden' && node.attrs['aria-hidden'] === 'true';
}
function layerByClass(root, cls) {
  return walkFakeNodes(root).find((n) => String(n.className || '').split(/\s+/).includes(cls)) || null;
}
function textOfTree(node) {
  let out = String(node && node.textContent ? node.textContent : '');
  for (const kid of (node && node.children) || []) out += textOfTree(kid);
  return out;
}

// 3a. 原生共享缓存里已有动作图夹具字节 → overlay.js 应选 motion、渲染 player 元素、回报真实模式；tap/suspend/resume 不抛。
{
  const seeded = publicMotion.entries.map((entry) => ({ id: entry.id, mime: entry.mime, bytes: motionBytes(entry.id) }));
  const smoke = await runOverlayNativeSmoke({
    label: 'motion', manifestHostText: manifestText, prefsHost: { size: 'm', reduceMotion: false, autoActivity: true }, seedAssets: seeded,
  });
  ok(Boolean(smoke.api) && typeof smoke.api.tap === 'function' && typeof smoke.api.suspend === 'function' && typeof smoke.api.resume === 'function' && typeof smoke.api.assetUpdated === 'function', 'overlay.js 暴露 __genzaiOverlay.tap/suspend/resume/assetUpdated');
  const last = [...smoke.reports].reverse().find((r) => r.mode === 'motion');
  ok(Boolean(last), 'overlay.js 运行时（原生缓存）：有动作图字节 → 回报 mode=motion', JSON.stringify(smoke.reports.slice(-3)));
  ok(last && ['video', 'image'].includes(last.status), 'overlay.js 运行时（原生缓存）：经 GenzaiOverlayHost.readAsset 读到字节并 show 到视频/静态画面（夹具，不是真机）', JSON.stringify(last));
  ok(smoke.stageHost.children.length > 0, 'overlay.js 运行时（原生缓存）：player 元素已挂到 stage-host');
  ok(last && last.entries === publicMotion.entries.length && last.bytes > 0, 'overlay.js 运行时（原生缓存）：回报原生共享缓存条目数/字节');
  ok(smoke.counts().listCalls >= 1 && smoke.counts().readCalls >= 1, 'overlay.js 运行时（原生缓存）：确实调用了 host.listAssets/readAsset', JSON.stringify(smoke.counts()));
  ok(smoke.cryptoOverridden === true, 'fix3：假 DOM 运行时已模拟 crypto.subtle 不可用（真机 http 非安全上下文）仍能校验并播放');
  ok(smoke.stageHost.attrs['data-mode'] === 'motion', 'overlay.js 运行时（原生缓存）：stage data-mode=motion（不再有可见 badge，只写 DOM data 属性）');
  ok(placeholderNodesIn(smoke.stageHost).length === 0, '3a fix2：媒体已显示时占位泡节点已从 DOM 物理移除（不再叠在人物上）');
  ok(smoke.stageHost.classList.contains('has-media'), '3a fix2：stageHost.has-media 已置位（CSS 后备隐藏占位）');
  ok(visibleLayersIn(smoke.stageHost).length === 1, '3a fix2：video/image/whale/placeholder 中只有 1 层可见（无双层）', JSON.stringify(visibleLayersIn(smoke.stageHost).map((n) => `${n.className}:${n.hidden}:${n.style.display}:${n.style.visibility}`)));
  ok(!smoke.stageHost.classList.contains('is-loading'), '3a fix2：show 结束后 is-loading 已移除');
  let tapThrew = false;
  try { smoke.api.tap(); } catch { tapThrew = true; }
  ok(tapThrew === false, 'overlay.js 运行时（原生缓存）：轻点调用不抛（夹具无 pat 素材 → 本地轻晃）');
  await sleep(30);
  let lifecycleThrew = false;
  try { smoke.api.suspend(); await sleep(40); smoke.api.resume(); await sleep(220); smoke.api.suspend(); } catch { lifecycleThrew = true; }
  ok(lifecycleThrew === false, 'overlay.js 运行时（原生缓存）：suspend → resume → suspend 不抛');
  ok(smoke.networkCalls() === 0, 'overlay.js 运行时（原生缓存）：全程没有调用 fetch（离线本地）');
}

// 3b. 空缓存 + 无清单 → 占位（不假装在动）；只有此时才挂回小占位泡，且没有 badge。
{
  const smoke = await runOverlayNativeSmoke({
    label: 'placeholder', manifestHostText: '', prefsHost: { size: 'm' }, seedAssets: [],
  });
  await sleep(60);
  const last = smoke.reports[smoke.reports.length - 1];
  ok(last && last.mode === 'placeholder', 'overlay.js 运行时：无清单无原生缓存 → 回报 placeholder', JSON.stringify(last));
  ok(last && String(last.note).includes('回 App'), 'overlay.js 运行时：占位备注提示回 App 的桌宠页');
  ok(smoke.stageHost.attrs['data-mode'] === 'placeholder', 'overlay.js 运行时：占位时 stage data-mode=placeholder（无 badge 文案）');
  const ph = placeholderNodesIn(smoke.stageHost);
  ok(ph.length === 1 && ph[0].hidden === false, '3b fix2：真无素材时才挂回 1 个可见的小占位泡（下次 placeholder 重建/显示）', JSON.stringify(ph.map((n) => `${n.hidden}:${n.style.display}`)));
  ok(visibleLayersIn(smoke.stageHost).length === 1, '3b fix2：占位状态只有占位这一层可见');
  ok(!smoke.stageHost.classList.contains('has-media'), '3b fix2：占位状态没有 has-media');
  ok(smoke.networkCalls() === 0, 'overlay.js 运行时：占位路径也不联网');
  try { smoke.api.suspend(); } catch { /* ignore */ }
}

// 3d. 减少动态（偏好 reduceMotion=true）→ overlay.js 用同一原生缓存动作图但只显示静态锚点图（不播视频）。
{
  const seeded = publicMotion.entries.map((entry) => ({ id: entry.id, mime: entry.mime, bytes: motionBytes(entry.id) }));
  const smoke = await runOverlayNativeSmoke({
    label: 'reduced', manifestHostText: manifestText, prefsHost: { size: 's', reduceMotion: true, autoActivity: false }, seedAssets: seeded,
  });
  await sleep(80);
  const last = [...smoke.reports].reverse().find((r) => r.mode === 'motion');
  ok(Boolean(last), 'overlay.js 运行时（减少动态/原生缓存）：仍能读原生缓存动作图');
  ok(last && last.status === 'image', 'overlay.js 运行时（减少动态/原生缓存）：只显示静态样子（status=image，不播视频）', JSON.stringify(last));
  ok(placeholderNodesIn(smoke.stageHost).length === 0 && visibleLayersIn(smoke.stageHost).length === 1, '3d fix2：减少动态静态图时占位已从 DOM 移除、仅 1 层可见');
  ok(smoke.body.classList.contains('is-reduced'), 'overlay.js 运行时（减少动态/原生缓存）：body 带 is-reduced（停 CSS 动画/水鲸摆动）');
  ok(smoke.networkCalls() === 0, 'overlay.js 运行时（减少动态/原生缓存）：不联网');
  try { smoke.api.suspend(); } catch { /* ignore */ }
}

// 3e. 真机故障复现路径：主页面已有公开清单/但悬浮层起初读不到字节（原生缓存空）→ 占位；
//     主页面随后把核心字节推入原生缓存 → 原生调 __genzaiOverlay.assetUpdated() → 悬浮页自动重读并开始播，不再停在「还没缓存」。
{
  const smoke = await runOverlayNativeSmoke({
    label: 'push-recovery', manifestHostText: manifestText, prefsHost: { size: 'm', reduceMotion: false, autoActivity: true }, seedAssets: [],
  });
  ok(smoke.reports.length > 0 && smoke.reports[smoke.reports.length - 1].mode === 'placeholder', '3e 初始：原生缓存为空 → 回报 placeholder（复现主人看到的「还没缓存」）');
  ok(placeholderNodesIn(smoke.stageHost).length === 1, '3e 初始：占位状态有小占位泡 1 个');
  // 模拟主页面把动作图核心+缓存字节写进原生共享缓存（真实链路会经 petCacheBegin/Chunk/End）。
  for (const entry of publicMotion.entries) smoke.store.put(entry.id, entry.mime, motionBytes(entry.id));
  let updateThrew = false;
  try { smoke.api.assetUpdated(); } catch { updateThrew = true; }
  ok(updateThrew === false, '3e 原生缓存更新：__genzaiOverlay.assetUpdated() 调用不抛');
  await sleep(420);
  const last = [...smoke.reports].reverse().find((r) => r.mode === 'motion');
  ok(Boolean(last), '3e 原生缓存更新：悬浮页去抖重读后自动切到 mode=motion（不再停在「还没缓存」）', JSON.stringify(smoke.reports.slice(-3)));
  ok(smoke.stageHost.attrs['data-mode'] === 'motion', '3e 原生缓存更新：data-mode 从 placeholder 变为 motion');
  ok(placeholderNodesIn(smoke.stageHost).length === 0, '3e fix2：切到媒体后占位节点已从 DOM 物理移除（直击截图：不再叠大圆泡）', JSON.stringify(placeholderNodesIn(smoke.stageHost).map((n) => `${n.hidden}:${n.style.display}:${n.style.visibility}`)));
  ok(smoke.stageHost.classList.contains('has-media') && !smoke.stageHost.classList.contains('is-loading'), '3e fix2：has-media 已置位、is-loading 已清除');
  ok(visibleLayersIn(smoke.stageHost).length === 1, '3e fix2：媒体显示后只有 1 层可见（无双层/残留占位）', JSON.stringify(visibleLayersIn(smoke.stageHost).map((n) => n.className)));
  ok(smoke.networkCalls() === 0, '3e 原生缓存更新：全程不联网');
  try { smoke.api.suspend(); } catch { /* ignore */ }
}

// 3f. 原生字节/元数据与公开清单 sha256 不一致：规划不把它当已缓存（悬浮页诚实占位，不播坏字节）。
{
  const seeded = publicMotion.entries.map((entry) => {
    const raw = motionBytes(entry.id);
    const bad = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bad[i] = raw[i] ^ 0xff; // 与清单 sha256 不符的坏字节
    return { id: entry.id, mime: entry.mime, bytes: bad };
  });
  const smoke = await runOverlayNativeSmoke({
    label: 'corrupt', manifestHostText: manifestText, prefsHost: { size: 'm' }, seedAssets: seeded,
  });
  await sleep(60);
  const last = smoke.reports[smoke.reports.length - 1];
  ok(last && last.mode === 'placeholder', '3f 原生缓存被篡改：sha256 与公开清单不符 → 不规划为已缓存，诚实占位', JSON.stringify(last));
  ok(smoke.stageHost.attrs['data-mode'] === 'placeholder' && placeholderNodesIn(smoke.stageHost).length === 1, '3f 原生缓存被篡改：只有小占位泡（无媒体层）');
  ok(visibleLayersIn(smoke.stageHost).length === 1, '3f 原生缓存被篡改：仅占位这一层可见');
  try { smoke.api.suspend(); } catch { /* ignore */ }
}

// 3g. P72-S8-fix5：只有旧帧包 preview/idle/pat（原生缓存无动作图字节）→ 任意时刻只显示一个人物：
//     初始 base(pro-idle) 唯一可见；tap 立即气泡+轻弹；react 在 hidden 层预载 pro-pat，首帧就绪后同一帧隐藏 base 整层并显示 react；
//     pat 结束同一帧切回 base。全程不出现空白帧，也绝不允许 base 与 react 同时可见（fix4 的两人叠影已修）。
{
  const seeded = [
    { id: 'pro-idle', mime: 'image/png', bytes: idlePng },
    { id: 'pro-pat', mime: 'image/png', bytes: wavePng },
  ];
  const smoke = await runOverlayNativeSmoke({
    label: 'legacy', manifestHostText: JSON.stringify({ legacy: legacyManifest }), prefsHost: { size: 'm' }, seedAssets: seeded,
  });
  await sleep(80);
  const last = [...smoke.reports].reverse().find((r) => r.mode === 'legacy');
  ok(Boolean(last), '3g 旧帧包（原生缓存）：只有 legacy 字节 → mode=legacy', JSON.stringify(smoke.reports.slice(-2)));
  ok(last && last.status === 'image', '3g 旧帧包（原生缓存）：首帧显示 PNG（preview/待机静态图先可见）', JSON.stringify(last));
  ok(placeholderNodesIn(smoke.stageHost).length === 0 && visibleLayersIn(smoke.stageHost).length === 1, '3g fix2：pro 静态图显示时占位已移除、仅 1 层可见');
  const baseLayer = layerByClass(smoke.stageHost, 'overlay-base');
  const reactLayer = layerByClass(smoke.stageHost, 'overlay-react');
  const fxNode = layerByClass(smoke.stageHost, 'overlay-fx');
  ok(Boolean(baseLayer && reactLayer && fxNode), '3g fix4：舞台含 base / react / fx 三层');
  ok(baseLayer.hidden !== true && reactLayer.hidden === true, '3g fix5：初始只有 base 可见（react 整层 hidden，不是透明叠在上面）');
  ok(visibleLayersIn(baseLayer).length === 1 && String(visibleLayersIn(baseLayer)[0].className).includes('pet-player-img'), '3g fix4：base 层显示 pro-idle 静态图');
  ok(!reactLayer.classList.contains('is-on') && visibleLayersIn(reactLayer).length === 0, '3g fix4：未点击前 react 层隐藏且无可见媒体');
  // 轻点：同一 tick 内就出现反馈，不等任何异步素材加载
  let tapThrew = false;
  try { smoke.api.tap(); } catch { tapThrew = true; }
  ok(tapThrew === false, '3g fix4：轻点调用不抛');
  ok(fxNode.classList.contains('is-on') && textOfTree(fxNode).includes('♥'), '3g 轻点立即出现台词/爱心气泡（不静默）', JSON.stringify({ text: textOfTree(fxNode) }));
  ok(baseLayer.classList.contains('is-poked'), '3g 轻点立即给当前可见层加 is-poked 轻弹反馈');
  ok(visibleLayersIn(baseLayer).length === 1 && visibleLayersIn(smoke.stageHost).length === 1, '3g 轻点瞬间 base 层仍显示原 idle 媒体（唯一可见、无空白帧）');
  // 多次采样（覆盖预载→同一帧切换→react 显示）：任意时刻 stage 里可见人物层数必须恰好 1（≤1 不重叠，且 ≥1 不空白）。
  let counts = [];
  for (const waitMs of [0, 15, 25, 35, 50, 70, 110]) {
    if (waitMs) await sleep(waitMs);
    counts.push(visibleLayersIn(smoke.stageHost).length);
  }
  ok(counts.length > 0 && counts.every((c) => c === 1), '3g fix5：tap 后各时刻可见人物层数恒为 1（无重叠=最多 1，无空白=最少 1）', JSON.stringify(counts));
  ok(baseLayer.children.some((n) => String(n.className).includes('pet-player-img') && n.hidden === false), '3g fix5：base 层 idle 图节点未被清空/销毁（切换期间作为上一帧缓冲保留，只是整层 hidden）');
  // 此时 pat 首帧已就绪：同一帧切到 react，base 整层 hidden，stage 仍只有 1 个人物可见。
  ok(reactLayer.hidden === false && reactLayer.classList.contains('is-on'), '3g fix5：pat 首帧就绪后 react 整层显示（is-on，hidden 属性移除）');
  ok(baseLayer.hidden === true && baseLayer.classList.contains('is-swapped') && baseLayer.attrs && baseLayer.attrs.hidden === '', '3g fix5：同一帧把 base 整层隐藏（hidden 属性 + is-swapped），不再与 react 同显');
  ok(visibleLayersIn(baseLayer).length === 0 && visibleLayersIn(reactLayer).length === 1 && visibleLayersIn(smoke.stageHost).length === 1, '3g fix5：react 显示期间可见人物只有 react 这一层（base 不可见、无重叠）', JSON.stringify({ base: visibleLayersIn(baseLayer).length, react: visibleLayersIn(reactLayer).length, stage: visibleLayersIn(smoke.stageHost).length }));
  ok(String(visibleLayersIn(reactLayer)[0].className).includes('pet-player-img') && Boolean(visibleLayersIn(reactLayer)[0].src), '3g fix5：react 层显示已加载的 pro-pat（image.src 已设置）');
  const baseReport = [...smoke.reports].reverse().find((r) => r.mode === 'legacy');
  ok(Boolean(baseReport) && baseReport.entryId === 'pro-idle', '3g fix4：report 的 base 状态仍是 pro-idle（pat 只在 react 层显示，不替换 base player 状态）', JSON.stringify(baseReport));
  // pat 停留上限后同一帧切回 base：无空白/无重叠/无占位
  await sleep(1900);
  ok(!reactLayer.classList.contains('is-on') && reactLayer.hidden === true, '3g fix5：pat 结束 react 整层隐藏（is-on 移除 + hidden 属性）');
  ok(baseLayer.hidden !== true && !baseLayer.classList.contains('is-swapped'), '3g fix5：pat 结束同一帧恢复 base 可见');
  ok(visibleLayersIn(smoke.stageHost).length === 1 && visibleLayersIn(reactLayer).length === 0 && visibleLayersIn(baseLayer).length === 1, '3g fix5：回 idle 后只显示 base 的 pro-idle（1 层、无重叠、无空白）');
  ok(placeholderNodesIn(smoke.stageHost).length === 0, '3g fix5：pat→idle 全程无占位残留');
  // 统计：整轮里 stage 可见人物层数从未 >1；采样点也从未为 0（同一帧切换）
  ok(counts.every((c) => c <= 1), '3g fix5：全程可见人物层数从未超过 1（杜绝两人叠影）');
  try { smoke.api.suspend(); } catch { /* ignore */ }
}

// 3i. P72-S8-fix4：原生没有独立 pat 素材（actions.pat 缺失/与 idle 相同）时，点击仍有明确本地反馈（气泡+轻弹），且不叠空层/不空白。
{
  const noPatLegacy = {
    ...legacyManifest,
    forms: { ...legacyManifest.forms, pro: { ...legacyManifest.forms.pro, actions: { idle: 'pro-idle' } } },
    entries: legacyManifest.entries.filter((e) => e.id !== 'pro-pat'),
  };
  eq(overlayLegacyPat(noPatLegacy, 'pro'), null, '3i overlayLegacyPat：没有独立 pat 素材返回 null（不拿 idle 冒充 pat）');
  ok(Boolean(overlayLegacyPat(legacyManifest, 'pro')), '3i overlayLegacyPat：有独立 pat 素材返回 {form,assetId}');
  const smoke = await runOverlayNativeSmoke({
    label: 'nopat', manifestHostText: JSON.stringify({ legacy: noPatLegacy }), prefsHost: { size: 'm' },
    seedAssets: [{ id: 'pro-idle', mime: 'image/png', bytes: idlePng }],
  });
  await sleep(80);
  const baseLayer = layerByClass(smoke.stageHost, 'overlay-base');
  const reactLayer = layerByClass(smoke.stageHost, 'overlay-react');
  const fxNode = layerByClass(smoke.stageHost, 'overlay-fx');
  ok(Boolean(baseLayer && reactLayer && fxNode) && visibleLayersIn(baseLayer).length === 1, '3i 无 pat 素材：base 正常显示 pro-idle');
  smoke.api.tap();
  ok(fxNode.classList.contains('is-on') && textOfTree(fxNode).includes('♥'), '3i 无 pat 素材：轻点仍有明确台词/爱心气泡反馈（不静默）', JSON.stringify(textOfTree(fxNode)));
  ok(baseLayer.classList.contains('is-poked'), '3i 无 pat 素材：轻点仍有 base 层轻弹反馈');
  await sleep(160);
  ok(!reactLayer.classList.contains('is-on') && visibleLayersIn(reactLayer).length === 0, '3i 无 pat 素材：不创建/不显示空的 react 层（不盖住 base、不空白）');
  ok(visibleLayersIn(baseLayer).length === 1 && placeholderNodesIn(smoke.stageHost).length === 0, '3i 无 pat 素材：全程 base idle 可见、无占位/无空白');
  try { smoke.api.suspend(); } catch { /* ignore */ }
}

// 3j. 减少动态（reduceMotion=true）下轻点：只显示静态气泡/不播 pat 视频、不淡入 react 层，base 仍可见。
{
  const seeded = [{ id: 'pro-idle', mime: 'image/png', bytes: idlePng }, { id: 'pro-pat', mime: 'image/png', bytes: wavePng }];
  const smoke = await runOverlayNativeSmoke({
    label: 'reduced-tap', manifestHostText: JSON.stringify({ legacy: legacyManifest }), prefsHost: { size: 'm', reduceMotion: true }, seedAssets: seeded,
  });
  await sleep(80);
  const baseLayer = layerByClass(smoke.stageHost, 'overlay-base');
  const reactLayer = layerByClass(smoke.stageHost, 'overlay-react');
  const fxNode = layerByClass(smoke.stageHost, 'overlay-fx');
  smoke.api.tap();
  ok(fxNode.classList.contains('is-on'), '3j 减少动态：轻点仍有台词气泡反馈');
  ok(!baseLayer.classList.contains('is-poked'), '3j 减少动态：不加轻弹动画 class');
  await sleep(120);
  ok(!reactLayer.classList.contains('is-on') && visibleLayersIn(reactLayer).length === 0, '3j 减少动态：不播 pat 视频/不叠 react 层');
  ok(visibleLayersIn(baseLayer).length === 1 && placeholderNodesIn(smoke.stageHost).length === 0, '3j 减少动态：base 静态图始终可见，无空白');
  try { smoke.api.suspend(); } catch { /* ignore */ }
}

// 3h. P72-S8-fix3 回归（真机根因）：原生元数据/公开清单都齐（规划成 legacy），但 readAsset 返回的字节坏了，
//     且运行环境没有 crypto.subtle（http 非安全上下文）→ 悬浮页纯 JS verify 必须判坏、删坏缓存、诚实占位，不能显示坏图/卡死。
{
  const store = createFakeNativeStore();
  store.put('pro-idle', 'image/png', idlePng);
  store.put('pro-pat', 'image/png', wavePng);
  // 只篡改 bin 字节、保留 sidecar 元数据（sha/size 仍与清单一致）→ 规划会选 legacy，播放时 verify 才失败。
  store.files.get('pro-idle').bytes = new Uint8Array(idlePng.length).fill(0x5a);
  const smoke = await runOverlayNativeSmoke({
    label: 'corrupt-bytes', manifestHostText: JSON.stringify({ legacy: legacyManifest }), prefsHost: { size: 'm' }, seedAssets: [], store,
  });
  await sleep(120);
  const last = smoke.reports[smoke.reports.length - 1];
  ok(last && last.mode === 'legacy' && last.status === 'placeholder', '3h 元数据正常但字节损坏：规划 legacy → 校验失败后悬浮页诚实回到 placeholder（不显示坏图/不崩）', JSON.stringify(last));
  ok(!smoke.store.files.has('pro-idle'), '3h 损坏的原生字节被 loader 通过 deleteAsset 清掉（不会每轮重复读到坏缓存）');
  ok(placeholderNodesIn(smoke.stageHost).length === 1 && visibleLayersIn(smoke.stageHost).length === 1, '3h 校验失败后只显示 1 个小占位层（没有残留坏媒体层）');
  ok(smoke.networkCalls() === 0, '3h 校验失败也不联网');
  try { smoke.api.suspend(); } catch { /* ignore */ }
}

// 3c. S7 pet-cache 回归（P72-S8 修复）：不传 backend 时真的走 IndexedDB，两个 cache 实例共享同一库；
//     IndexedDB 打不开仍回退内存（不白屏）。
{
  const fake = createFakeIndexedDB([]);
  const c1 = createPetAssetCache({ indexedDB: fake });
  eq(c1.backendKind(), 'indexeddb', 'S7 回归：createPetAssetCache({indexedDB}) 选中 indexeddb 后端（修复前 usingMemory 恒 true → memory）');
  const key = petAssetCacheKey('genzai-pet-assets', 'pet-v1-x', 'pro-idle');
  const bytes = new Uint8Array([9, 8, 7, 6]);
  eq(await c1.put({ key, packId: 'genzai-pet-assets', version: 'pet-v1-x', entryId: 'pro-idle', mime: 'image/png', bytes, at: T0 }), true, 'S7 回归：IndexedDB 后端 put 成功');
  const c2 = createPetAssetCache({ indexedDB: fake }); // 模拟另一个页面/另一个 WebView（悬浮页）重新打开同一库
  const got = await c2.get(key);
  ok(got && got.bytes instanceof Uint8Array && got.bytes.length === 4 && got.mime === 'image/png', 'S7 回归：第二个 cache 实例能读到同一 IndexedDB 里的记录（跨页面共享）');
  const stats2 = await c2.stats();
  ok(stats2.entries === 1 && stats2.bytes === 4, 'S7 回归：第二个实例 stats 正确（entries=1, bytes=4）', JSON.stringify(stats2));
  eq(await c2.remove(key), true, 'S7 回归：IndexedDB 后端 remove 成功');
  eq(await c2.get(key), null, 'S7 回归：删除后读不到');
  const brokenIDB = { open: () => { const r = {}; queueMicrotask(() => { r.error = new Error('idb denied'); if (typeof r.onerror === 'function') r.onerror(); }); return r; } };
  const c3 = createPetAssetCache({ indexedDB: brokenIDB });
  eq(await c3.get(key), null, 'S7 回归：IndexedDB 打不开时 get 回落内存返回 null（不抛）');
  eq(c3.backendKind(), 'memory', 'S7 回归：IndexedDB 失败后 backendKind=memory');
  await c3.put({ key, packId: 'genzai-pet-assets', version: 'pet-v1-x', entryId: 'pro-idle', mime: 'image/png', bytes, at: T0 });
  const memGot = await c3.get(key);
  ok(memGot && memGot.bytes.length === 4, 'S7 回归：回退内存后 put/get 仍可用（本页生命周期内不白屏）');
}

// ════════════════════════════════════════════════════════════════════════
// 4. P72-S8-fix：主页面 → 原生共享缓存字节协议（JS 侧）+ 悬浮页读取（假桥/假宿主的 Node 模拟；不是真机）
// ════════════════════════════════════════════════════════════════════════
function createFakePetBridge(store, { failChunkAt = -1, manifestEntries = null } = {}) {
  const calls = [];
  let session = null;
  let chunkIndex = 0;
  const reply = (obj) => JSON.stringify(obj);
  return {
    calls,
    petCacheBegin(id, mime, size) {
      calls.push(['begin', id, mime, size]);
      if (!isValidNativeAssetId(id)) return reply({ ok: false, code: 'PET_CACHE_ID' });
      if (!['video/webm', 'image/png', 'image/gif', 'image/webp', 'image/jpeg', 'application/json'].includes(String(mime))) return reply({ ok: false, code: 'PET_CACHE_MIME' });
      if (!Number.isInteger(size) || size <= 0 || size > 2 * 1024 * 1024) return reply({ ok: false, code: 'PET_CACHE_SIZE' });
      if (manifestEntries && !manifestEntries.some((e) => e.id === id)) return reply({ ok: false, code: 'PET_CACHE_NOT_IN_MANIFEST' });
      session = { id, mime, size, total: 0, chunks: [] };
      chunkIndex = 0;
      return reply({ ok: true, id, size });
    },
    petCacheChunk(b64) {
      chunkIndex += 1;
      calls.push(['chunk', chunkIndex, String(b64).length]);
      if (!session) return reply({ ok: false, code: 'PET_CACHE_STATE' });
      if (failChunkAt > 0 && chunkIndex === failChunkAt) return reply({ ok: false, code: 'PET_CACHE_WRITE' });
      const bytes = new Uint8Array(Buffer.from(String(b64 || ''), 'base64'));
      if (!bytes.length) return reply({ ok: false, code: 'PET_CACHE_EMPTY' });
      if (session.total + bytes.length > session.size) { session = null; return reply({ ok: false, code: 'PET_CACHE_SIZE' }); }
      session.chunks.push(bytes);
      session.total += bytes.length;
      return reply({ ok: true, written: session.total });
    },
    petCacheEnd() {
      calls.push(['end']);
      if (!session) return reply({ ok: false, code: 'PET_CACHE_STATE' });
      const s = session;
      session = null;
      if (s.total !== s.size) return reply({ ok: false, code: 'PET_CACHE_SIZE' });
      const merged = new Uint8Array(s.total);
      let offset = 0;
      for (const part of s.chunks) { merged.set(part, offset); offset += part.length; }
      store.put(s.id, s.mime, merged);
      const meta = store.files.get(s.id);
      if (manifestEntries) {
        const entry = manifestEntries.find((e) => e.id === s.id);
        if (!entry || entry.mime !== s.mime || entry.bytes !== s.size || entry.sha256 !== meta.sha256) return reply({ ok: false, code: 'PET_CACHE_NOT_PUBLIC' });
      }
      return reply({ ok: true, id: s.id, size: meta.size, sha256: meta.sha256 });
    },
    petCacheAbort() { calls.push(['abort']); session = null; return reply({ ok: true }); },
    petCacheList() { calls.push(['list']); return store.listAssetsJson(); },
    petCacheClear() { calls.push(['clear']); store.files.clear(); return reply({ ok: true }); },
  };
}
{
  // id 白名单 / base64 / 旧桥兼容
  for (const good of ['anchor-idle', 'pro-idle', 'loop-idle-loop', 'a', 'A1_b-2.3']) ok(isValidNativeAssetId(good), `合法素材 id：${good}`);
  for (const bad of ['', null, undefined, '../x', 'a/b', 'a\\b', '.hidden', 'a b', 'x'.repeat(81), 'a..b', '中文id', 'id:1']) ok(!isValidNativeAssetId(bad), `非法素材 id 被拒：${String(bad).slice(0, 20)}`);
  eq(bytesToBase64(new Uint8Array([1, 2, 3])), 'AQID', 'bytesToBase64 标准 base64');
  eq(bytesToBase64(new Uint8Array([1, 2, 3])).length, 4, 'base64 长度正确');
  ok(nativeCacheBridge(null) === null && nativeCacheBridge({}) === null && nativeCacheBridge({ petCacheBegin() {} }) === null, '旧桥/缺方法 → nativeCacheBridge 返回 null（自动跳过）');
  const oldBridge = { getStatus() { return '{"ok":true}'; } };
  const oldPush = await pushPetAssetToNative(oldBridge, { id: 'anchor-idle', mime: 'image/png' }, new Uint8Array([1, 2]));
  eq(oldPush.code, 'PET_NATIVE_UNSUPPORTED', '旧壳无 petCache* 方法：push 返回不支持（不抛、不影响网页）');
  eq((await clearNativeAssets(oldBridge)).code, 'PET_NATIVE_UNSUPPORTED', '旧壳无 petCacheClear：返回不支持');
  // 用夹具公开清单里的条目跑分块写入
  const store = createFakeNativeStore();
  const bridge = createFakePetBridge(store, { manifestEntries: publicMotion.entries });
  ok(nativeCacheBridge(bridge) === bridge, '新壳（有 begin/chunk/end）→ nativeCacheBridge 返回桥');
  const entry = publicMotion.entries.find((e) => e.id === 'anchor-idle');
  const pushed = await pushPetAssetToNative(bridge, entry, motionBytes('anchor-idle'));
  ok(pushed.ok === true && pushed.id === 'anchor-idle', '分块写原生缓存：begin→chunk→end 成功', JSON.stringify(pushed));
  eq(pushed.sha256, entry.sha256, '分块写原生缓存：end 返回 sha256 与公开清单条目一致');
  const stored = store.files.get('anchor-idle');
  ok(Boolean(stored) && Buffer.compare(Buffer.from(stored.bytes), Buffer.from(motionBytes('anchor-idle'))) === 0, '原生共享缓存字节与夹具原始字节逐字节一致');
  eq(JSON.stringify(bridge.calls.map((c) => c[0])), JSON.stringify(['begin', 'chunk', 'end']), '小块素材调用序列 begin → chunk → end');
  // 失败路径：第二个 chunk 失败 → abort，不产生半成品
  const store2 = createFakeNativeStore();
  const bridge2 = createFakePetBridge(store2);
  const big = new Uint8Array(120 * 1024);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 31 + 7) & 0xff;
  eq(Math.ceil(big.length / NATIVE_CACHE_CHUNK_BYTES), 3, '120KB 素材按 48KB 分 3 块');
  const bigRes = await pushPetAssetToNative(bridge2, { id: 'anchor-idle', mime: 'image/png', bytes: big.length }, big);
  ok(bigRes.ok === true && store2.files.get('anchor-idle').bytes.length === big.length, '大素材分块写：重组后字节长度一致');
  eq(bridge2.calls.filter((c) => c[0] === 'chunk').length, 3, '大素材分块写：chunk 调用 3 次');
  ok(Buffer.compare(Buffer.from(store2.files.get('anchor-idle').bytes), Buffer.from(big)) === 0, '大素材分块写：重组字节逐字节一致');
  const store3 = createFakeNativeStore();
  const bridge3 = createFakePetBridge(store3, { failChunkAt: 2 });
  const failRes = await pushPetAssetToNative(bridge3, { id: 'anchor-idle', mime: 'image/png', bytes: big.length }, big);
  eq(failRes.ok, false, '分块中途失败：push 返回 ok:false');
  ok(bridge3.calls.some((c) => c[0] === 'abort'), '分块中途失败：调用 petCacheAbort 清理临时文件');
  ok(store3.files.size === 0, '分块中途失败：原生缓存不留下半成品');
  const badIdRes = await pushPetAssetToNative(bridge3, { id: '../evil', mime: 'image/png', bytes: 4 }, new Uint8Array([1, 2, 3, 4]));
  eq(badIdRes.code, 'PET_NATIVE_CACHE_INPUT', '非法 id 在 JS 侧直接拒（不发 begin）');
  // petCacheList / petCacheClear
  const listed = await listNativeAssets(bridge2);
  ok(listed && listed['anchor-idle'] && listed['anchor-idle'].size === big.length, 'petCacheList 返回原生缓存元数据');
  await clearNativeAssets(bridge2);
  eq(store2.files.size, 0, 'petCacheClear 清空原生共享缓存');
  ok(bridge2.calls.some((c) => c[0] === 'clear'), 'petCacheClear 走桥方法 petCacheClear');

  // computeNativePushPlan：已最新跳过 / 核心优先 / 已缓存补推 / 未缓存核心标记 network
  const allNative = {};
  for (const e of publicMotion.entries) allNative[e.id] = { size: e.bytes, sha256: e.sha256, mime: e.mime };
  const planAllFresh = computeNativePushPlan({ motionManifest: publicMotion, cachedIds: new Set(publicMotion.entries.map((e) => e.id)), nativeAssets: allNative });
  eq(planAllFresh.length, 0, '主页面补推计划：原生已是最新（size+sha256 一致）→ 全部跳过、不重推');
  const planEmpty = computeNativePushPlan({ motionManifest: publicMotion, cachedIds: new Set(), nativeAssets: {} });
  const coreIds = publicMotion.entries.filter((e) => publicMotion.core.includes(e.id)).map((e) => e.id);
  ok(coreIds.length >= 1 && coreIds.every((id) => planEmpty.some((i) => i.entry.id === id && i.source === 'network')), '主页面补推计划：未缓存的动作图 core 条目标记 network（在线时下载后推）');
  ok(planEmpty.every((i) => i.source === 'network'), '主页面补推计划：未缓存且非 core 的条目不在计划里（不额外为推缓存下载）');
  const planCached = computeNativePushPlan({ motionManifest: publicMotion, cachedIds: new Set(publicMotion.entries.map((e) => e.id)), nativeAssets: {} });
  eq(planCached.length, publicMotion.entries.length, '主页面补推计划：已缓存动作图条目全部补推给原生（含以后新增的 motion 条目）');
  ok(planCached.every((i) => i.source === 'cache'), '主页面补推计划：已缓存条目用 cache 源（只读本地缓存，不联网）');
  const planStale = computeNativePushPlan({ motionManifest: publicMotion, cachedIds: new Set(), nativeAssets: { 'anchor-idle': { size: 1, sha256: '0'.repeat(64) } } });
  ok(planStale.some((i) => i.entry.id === 'anchor-idle'), '主页面补推计划：原生旧字节 sha/size 不匹配 → 重新列入补推');
  const planLegacy = computeNativePushPlan({ legacyManifest, cachedIds: new Set(['pro-idle', 'pro-pat']), nativeAssets: {} });
  const legacyIds = planLegacy.map((i) => `${i.entry.id}:${i.source}`);
  ok(legacyIds.includes('pro-idle:cache') && legacyIds.includes('pro-pat:cache'), '主页面补推计划（旧帧包）：已缓存 preview/idle/pat 补推（cache 源）');
  ok(legacyIds.includes('flash-idle:network'), '主页面补推计划（旧帧包）：未缓存的其它形态 preview/idle 标记 network（在线时下载后推）');
  ok(planLegacy.length <= 4, '主页面补推计划（旧帧包）：不为已缓存以外的大视频额外下载', JSON.stringify(legacyIds));
  // fix4：pat 必须保证送到原生——即使主页面还没缓存它，在线时也标记 network 预载入 IDB/native。
  const planLegacyCold = computeNativePushPlan({ legacyManifest, cachedIds: new Set(['pro-idle']), nativeAssets: {} });
  const legacyColdIds = planLegacyCold.map((i) => `${i.entry.id}:${i.source}`);
  ok(legacyColdIds.includes('pro-pat:network'), '主页面补推计划（fix4）：未缓存的同形态 pat 也标记 network（在线下载入 IDB 并推原生，点击才有 pat 可播）', JSON.stringify(legacyColdIds));
  ok(legacyColdIds.includes('pro-preview:network') || legacyColdIds.includes('pro-idle:cache'), '主页面补推计划（fix4）：pat 与 preview/idle 一并覆盖当前形态');
  const planLegacyFresh = computeNativePushPlan({ legacyManifest, cachedIds: new Set(['pro-idle', 'pro-pat']), nativeAssets: {
    'pro-idle': { size: legacyManifest.entries.find((e) => e.id === 'pro-idle').bytes, sha256: legacyManifest.entries.find((e) => e.id === 'pro-idle').sha256 },
    'pro-pat': { size: legacyManifest.entries.find((e) => e.id === 'pro-pat').bytes, sha256: legacyManifest.entries.find((e) => e.id === 'pro-pat').sha256 },
    'flash-idle': { size: legacyManifest.entries.find((e) => e.id === 'flash-idle').bytes, sha256: legacyManifest.entries.find((e) => e.id === 'flash-idle').sha256 },
  } });
  eq(planLegacyFresh.length, 0, '主页面补推计划（fix4）：原生已有 preview/idle/pat 且 size+sha256 一致 → 跳过不重推');
  has(syncModuleJs, "add(entry, legacyManifest, cached.has(String(patId)) ? 'cache' : 'network')", '同步模块：legacy pat 已缓存推 cache、未缓存标记 network');
}

// 4b. 端到端 Node 模拟：主页面把夹具字节经分块协议写进共享假原生存储 → 悬浮页用同一存储（不预置 seed）读到并开始播。
{
  const store = createFakeNativeStore();
  const bridge = createFakePetBridge(store, { manifestEntries: publicMotion.entries });
  let allPushed = true;
  for (const entry of publicMotion.entries) {
    const res = await pushPetAssetToNative(bridge, entry, motionBytes(entry.id));
    if (!res.ok) { allPushed = false; break; }
  }
  ok(allPushed, '4b 主页面分块协议：把夹具动作图全部条目写入原生共享缓存');
  eq(store.files.size, publicMotion.entries.length, '4b 原生存储里条目数 = 动作图清单条目数');
  const smoke = await runOverlayNativeSmoke({
    label: 'roundtrip', manifestHostText: manifestText,
    prefsHost: { size: 'm', reduceMotion: false, autoActivity: true }, seedAssets: [], store,
  });
  await sleep(80);
  const last = [...smoke.reports].reverse().find((r) => r.mode === 'motion');
  ok(Boolean(last), '4b 端到端模拟：悬浮页从同一原生存储读到字节（不依赖 IndexedDB）→ mode=motion', JSON.stringify(smoke.reports.slice(-2)));
  ok(last && ['video', 'image'].includes(last.status), '4b 端到端模拟：播放器得到真实字节并进入 video/image 状态', JSON.stringify(last));
  eq(last && last.entryId ? store.files.has(last.entryId) : false, true, '4b 端到端模拟：播放的条目 id 在原生共享存储中存在');
  try { smoke.api.suspend(); } catch { /* ignore */ }
}

console.log(`\nP72-S8 安卓悬浮门禁：${passed} 项通过，${failed} 项失败（静态契约 + overlay-core 单测 + 原生共享缓存分块协议/假 DOM 运行时冒烟；不含真机）`);
if (failed > 0) process.exit(1);
