package ai.genzai.mobile

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.webkit.JavascriptInterface
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * P72-S8：进程内共享的悬浮层诊断状态（不存密钥/正文；只在内存）。
 * `cacheEntries/cacheBytes` 由角色页 `reportCacheStats` 或悬浮页 `GenzaiOverlayHost.report` 回报，
 * 只用于 `getStatus().cache` 展示，不参与任何缓存读写/校验。
 */
object PetOverlayState {
    @Volatile var cacheEntries: Int = 0
    @Volatile var cacheBytes: Int = 0
    @Volatile var overlayMode: String = "off"
    @Volatile var overlayNote: String = ""
    @Volatile var lastStartError: String = ""
    // P72-S8-fix3 真机诊断（只增不泄密：计数 + 短码，不含 id 以外内容/路径/密钥）：主页面推送原生缓存的结果。
    @Volatile var pushOk: Int = 0
    @Volatile var pushFail: Int = 0
    @Volatile var lastPushCode: String = ""

    fun applyReport(raw: String?) {
        try {
            val obj = JSONObject(raw ?: return)
            if (obj.has("entries")) cacheEntries = obj.optInt("entries", cacheEntries).coerceIn(0, 100000)
            if (obj.has("bytes")) cacheBytes = obj.optInt("bytes", cacheBytes).coerceAtLeast(0)
            val mode = obj.optString("mode", "")
            if (mode.isNotEmpty()) overlayMode = mode.take(24)
            if (obj.has("note")) overlayNote = obj.optString("note", "").take(160)
        } catch (_: Exception) { /* 回报坏了不影响任何状态 */ }
    }
}

/**
 * P72-S8：`window.GenzaiPetBridge` 的原生实现（契约见 `_work/P72/s7/NATIVE-BRIDGE-CONTRACT.md`）。
 *
 * - 只注入主 WebView（网关页）；返回白名单字段的 JSON 字符串；不返回密钥/会话/路径/异常堆栈。
 * - 修改类方法要求当前页面 URL 仍是你配置的那台网关（`GatewayPolicy`）。
 * - `setOverlayEnabled` 幂等；未授权 → 打开系统「显示在其他应用上层」页并立即回 PET_NATIVE_PERMISSION；
 *   已授权 → 启动前台服务并等它真的起来/停下后再按真实 `serviceRunning` 回包。
 * - 桥方法跑在 WebView 的 JavaBridge 线程：起 Activity/Service 都 post 到主线程，等待用短轮询（≤ 1200ms）。
 */
class PetOverlayBridge(private val activity: Activity) {
    private val app: Context = activity.applicationContext
    private val main = Handler(Looper.getMainLooper())

    @Volatile
    private var lastGatewayPage: String = ""

    /**
     * MainActivity 在主框架开始加载时更新（UI 线程）；只在来源是网关时为真。
     * 桥方法跑在 JavaBridge 线程：这里不跨线程读 WebView.url，只读这个由 UI 线程写入的快照。
     */
    @Synchronized
    fun notePageUrl(url: String?) {
        lastGatewayPage = if (!url.isNullOrEmpty() && GatewayPolicy.isGateway(url, ShellPrefs(app).baseUrl)) url else ""
    }

    private fun sourceOk(): Boolean {
        val candidate = lastGatewayPage
        return GatewayPolicy.isGateway(candidate, ShellPrefs(app).baseUrl)
    }

    private fun notificationPermission(): String {
        if (Build.VERSION.SDK_INT < 33) return "granted"
        return if (ContextCompat.checkSelfPermission(app, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) "granted" else "denied"
    }

    private fun codeOf(prefs: ShellPrefs, running: Boolean, overlayAllowed: Boolean): String = when {
        !running && prefs.overlayEnabled -> "PET_NATIVE_SERVICE_STOPPED"
        running && PetOverlayState.overlayMode == "placeholder" -> "PET_NATIVE_NO_CACHE"
        !overlayAllowed && prefs.overlayEnabled -> "PET_NATIVE_PERMISSION"
        else -> ""
    }

    /** 契约字段 + 额外只读 `collapsed`（S7 normalize 会忽略未知字段）。 */
    private fun statusJson(): JSONObject {
        val prefs = ShellPrefs(app)
        val running = PetOverlayService.isRunning()
        val overlayAllowed = try { Settings.canDrawOverlays(app) } catch (_: Exception) { false }
        val notificationsOn = try { NotificationManagerCompat.from(app).areNotificationsEnabled() } catch (_: Exception) { false }
        val cache = JSONObject()
            .put("entries", PetOverlayState.cacheEntries.coerceAtLeast(0))
            .put("bytes", PetOverlayState.cacheBytes.coerceAtLeast(0))
        return JSONObject()
            .put("ok", true)
            .put("supported", true)
            .put("overlayEnabled", prefs.overlayEnabled)
            .put("serviceRunning", running)
            .put("overlayPermission", if (overlayAllowed) "granted" else "denied")
            .put("notificationPermission", notificationPermission())
            .put("notificationsEnabled", notificationsOn)
            .put("collapsed", running && prefs.overlayCollapsed)
            .put("code", codeOf(prefs, running, overlayAllowed))
            .put("cache", cache)
            // P72-S8-fix3 诊断扩展（S7 normalize 忽略未知字段）：推送成功/失败计数、最近短码、悬浮页回报模式。
            .put("cachePushOk", PetOverlayState.pushOk)
            .put("cachePushFail", PetOverlayState.pushFail)
            .put("lastCacheCode", PetOverlayState.lastPushCode)
            .put("overlayMode", PetOverlayState.overlayMode)
    }

    private fun reply(ok: Boolean, code: String = ""): String {
        val obj = JSONObject().put("ok", ok)
        if (code.isNotEmpty()) obj.put("code", code)
        return try { obj.put("status", statusJson()).toString() } catch (_: Exception) {
            if (ok) "{\"ok\":true}" else "{\"ok\":false,\"code\":\"PET_NATIVE_ERROR\"}"
        }
    }

    private fun waitUntil(timeoutMs: Long, condition: () -> Boolean): Boolean {
        val deadline = SystemClock.uptimeMillis() + timeoutMs
        while (SystemClock.uptimeMillis() < deadline) {
            if (condition()) return true
            try { Thread.sleep(15) } catch (_: InterruptedException) { return condition() }
        }
        return condition()
    }

    // ── 契约必需方法 ─────────────────────────────────────────────────────────

    @JavascriptInterface
    fun getStatus(): String = try {
        statusJson().put("ok", true).toString()
    } catch (_: Exception) {
        "{\"ok\":false,\"code\":\"PET_NATIVE_ERROR\"}"
    }

    @JavascriptInterface
    fun setOverlayEnabled(enabled: Boolean): String {
        if (!sourceOk()) return reply(false, "PET_NATIVE_SOURCE")
        return try {
            val prefs = ShellPrefs(app)
            if (!enabled) {
                prefs.overlayEnabled = false
                prefs.overlayCollapsed = false
                main.post { PetOverlayService.stopNow(app) }
                val stopped = waitUntil(1200L) { !PetOverlayService.isRunning() }
                reply(stopped, if (stopped) "" else "PET_NATIVE_SERVICE_STOPPED")
            } else {
                when {
                    !Settings.canDrawOverlays(app) -> {
                        prefs.overlayEnabled = false
                        main.post { openOverlaySettingsPage() }
                        reply(false, "PET_NATIVE_PERMISSION")
                    }
                    PetOverlayService.isRunning() && !prefs.overlayCollapsed -> {
                        prefs.overlayEnabled = true
                        reply(true)
                    }
                    else -> {
                        prefs.overlayEnabled = true
                        if (Build.VERSION.SDK_INT >= 33 && notificationPermission() != "granted") {
                            main.post { requestNotificationPermission() }
                        }
                        prefs.overlayCollapsed = false
                        PetOverlayState.lastStartError = ""
                        main.post {
                            try {
                                ContextCompat.startForegroundService(app, Intent(app, PetOverlayService::class.java).setAction(PetOverlayService.ACTION_START))
                            } catch (error: Exception) {
                                PetOverlayState.lastStartError = error.javaClass.simpleName.take(40)
                            }
                        }
                        val started = waitUntil(1500L) { PetOverlayService.isRunning() }
                        if (started) reply(true) else reply(false, "PET_NATIVE_SERVICE_STOPPED")
                    }
                }
            }
        } catch (_: Exception) {
            reply(false, "PET_NATIVE_ERROR")
        }
    }

    // ── 可选方法（S7 页面缺了不影响；S8 页面用来同步清单/偏好/统计）────────────

    @JavascriptInterface
    fun openOverlaySettings(): String {
        if (!sourceOk()) return "{\"ok\":false,\"code\":\"PET_NATIVE_SOURCE\"}"
        main.post { openOverlaySettingsPage() }
        return try { JSONObject().put("ok", true).toString() } catch (_: Exception) { "{\"ok\":true}" }
    }

    @JavascriptInterface
    fun getPreferences(): String = try {
        val prefs = ShellPrefs(app)
        JSONObject().put("ok", true)
            .put("size", prefs.overlaySize)
            .put("reduceMotion", prefs.overlayReduceMotion)
            .put("autoActivity", prefs.overlayAutoActivity)
            .toString()
    } catch (_: Exception) {
        "{\"ok\":false,\"code\":\"PET_NATIVE_ERROR\"}"
    }

    @JavascriptInterface
    fun setPreferences(json: String?): String {
        if (!sourceOk()) return "{\"ok\":false,\"code\":\"PET_NATIVE_SOURCE\"}"
        return try {
            val obj = JSONObject(json ?: "{}")
            val prefs = ShellPrefs(app)
            if (obj.has("size")) prefs.overlaySize = obj.optString("size", prefs.overlaySize)
            if (obj.has("reduceMotion")) prefs.overlayReduceMotion = obj.optBoolean("reduceMotion", prefs.overlayReduceMotion)
            if (obj.has("autoActivity")) prefs.overlayAutoActivity = obj.optBoolean("autoActivity", prefs.overlayAutoActivity)
            main.post { PetOverlayService.instance?.onPreferencesChanged() }
            JSONObject().put("ok", true).toString()
        } catch (_: Exception) {
            "{\"ok\":false,\"code\":\"PET_NATIVE_BAD_PREFS\"}"
        }
    }

    @JavascriptInterface
    fun setPetAssets(json: String?): String {
        if (!sourceOk()) return "{\"ok\":false,\"code\":\"PET_NATIVE_SOURCE\"}"
        val ok = PetOverlayStore.writeManifest(app, json)
        if (!ok) return "{\"ok\":false,\"code\":\"PET_NATIVE_BAD_MANIFEST\"}"
        // 新公开清单生效后，原生缓存里清单已不存在的旧素材清掉（同 id 的保留到新字节覆盖）。
        try { PetOverlayAssets.pruneNotInManifest(app) } catch (_: Exception) {}
        main.post { PetOverlayService.instance?.onAssetsChanged() }
        return try { JSONObject().put("ok", true).toString() } catch (_: Exception) { "{\"ok\":true}" }
    }

    // ── P72-S8-fix：原生共享素材缓存协议（主页面分块写已校验公开素材字节；悬浮页只读同一份原生缓存）──

    private fun bumpPushFail(code: String) {
        PetOverlayState.pushFail += 1
        PetOverlayState.lastPushCode = code.take(32)
    }

    @JavascriptInterface
    fun petCacheBegin(id: String?, mime: String?, size: Int): String {
        if (!sourceOk()) { bumpPushFail("PET_NATIVE_SOURCE"); return "{\"ok\":false,\"code\":\"PET_NATIVE_SOURCE\"}" }
        val result = try { PetOverlayAssets.begin(app, id, mime, size) } catch (_: Exception) {
            PetOverlayAssets.abort()
            null
        }
        if (result == null) { bumpPushFail("PET_NATIVE_CACHE_ERROR"); return "{\"ok\":false,\"code\":\"PET_NATIVE_CACHE_ERROR\"}" }
        if (!result.optBoolean("ok", false)) bumpPushFail(result.optString("code", "PET_CACHE_BEGIN"))
        return result.toString()
    }

    @JavascriptInterface
    fun petCacheChunk(base64: String?): String {
        if (!sourceOk()) { bumpPushFail("PET_NATIVE_SOURCE"); return "{\"ok\":false,\"code\":\"PET_NATIVE_SOURCE\"}" }
        val result = try { PetOverlayAssets.chunk(base64) } catch (_: Exception) {
            PetOverlayAssets.abort()
            null
        }
        if (result == null) { bumpPushFail("PET_NATIVE_CACHE_ERROR"); return "{\"ok\":false,\"code\":\"PET_NATIVE_CACHE_ERROR\"}" }
        if (!result.optBoolean("ok", false)) bumpPushFail(result.optString("code", "PET_CACHE_CHUNK"))
        return result.toString()
    }

    @JavascriptInterface
    fun petCacheEnd(): String {
        if (!sourceOk()) { bumpPushFail("PET_NATIVE_SOURCE"); return "{\"ok\":false,\"code\":\"PET_NATIVE_SOURCE\"}" }
        val result = try { PetOverlayAssets.end(app) } catch (_: Exception) { null }
        if (result == null) { bumpPushFail("PET_NATIVE_CACHE_ERROR"); return "{\"ok\":false,\"code\":\"PET_NATIVE_CACHE_ERROR\"}" }
        if (result.optBoolean("ok", false)) {
            PetOverlayState.pushOk += 1
            PetOverlayState.lastPushCode = "ok"
            main.post { PetOverlayService.instance?.onAssetsUpdated() }
        } else {
            bumpPushFail(result.optString("code", "PET_CACHE_END"))
        }
        return result.toString()
    }

    @JavascriptInterface
    fun petCacheAbort(): String = try { PetOverlayAssets.abort().toString() } catch (_: Exception) { "{\"ok\":true}" }

    @JavascriptInterface
    fun petCacheList(): String {
        if (!sourceOk()) return "{\"ok\":false,\"code\":\"PET_NATIVE_SOURCE\",\"assets\":{}}"
        return try { PetOverlayAssets.list(app).toString() } catch (_: Exception) {
            "{\"ok\":false,\"code\":\"PET_NATIVE_CACHE_ERROR\",\"assets\":{}}"
        }
    }

    @JavascriptInterface
    fun petCacheClear(): String {
        if (!sourceOk()) return "{\"ok\":false,\"code\":\"PET_NATIVE_SOURCE\"}"
        val ok = try { PetOverlayAssets.clear(app) } catch (_: Exception) { false }
        if (!ok) return "{\"ok\":false,\"code\":\"PET_NATIVE_CACHE_ERROR\"}"
        main.post { PetOverlayService.instance?.onAssetsUpdated() }
        return "{\"ok\":true}"
    }

    @JavascriptInterface
    fun reportCacheStats(json: String?): String {
        if (!sourceOk()) return "{\"ok\":false,\"code\":\"PET_NATIVE_SOURCE\"}"
        try {
            val obj = JSONObject(json ?: "{}")
            PetOverlayState.cacheEntries = obj.optInt("entries", 0).coerceIn(0, 100000)
            PetOverlayState.cacheBytes = obj.optInt("bytes", 0).coerceAtLeast(0)
        } catch (_: Exception) { /* 忽略坏回报 */ }
        return try { JSONObject().put("ok", true).toString() } catch (_: Exception) { "{\"ok\":true}" }
    }

    @JavascriptInterface
    fun getCacheInfo(): String = try {
        JSONObject().put("ok", true)
            .put("entries", PetOverlayState.cacheEntries.coerceAtLeast(0))
            .put("bytes", PetOverlayState.cacheBytes.coerceAtLeast(0))
            .toString()
    } catch (_: Exception) {
        "{\"ok\":false,\"code\":\"PET_NATIVE_ERROR\"}"
    }

    // ── 主线程动作 ───────────────────────────────────────────────────────────

    private fun openOverlaySettingsPage() {
        try {
            val intent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + app.packageName))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            app.startActivity(intent)
        } catch (_: Exception) {
            try {
                app.startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: Exception) { /* 打不开就保持真实未授权状态 */ }
        }
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return
        try {
            if (activity.isFinishing || activity.isDestroyed) return
            activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFICATIONS)
        } catch (_: Exception) { /* 用户拒绝也不阻塞悬浮服务 */ }
    }

    companion object {
        private const val REQ_NOTIFICATIONS = 7208
    }
}
