package ai.genzai.mobile

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.ByteArrayInputStream
import kotlin.math.roundToInt

/**
 * P72-S8：安卓系统级悬浮桌宠的前台服务。
 *
 * - 只在用户于角色页「桌宠」子页签打开开关且已获「显示在其他应用上层」后启动（不申请无障碍/不读屏/不截屏/不开机自启）。
 * - 一个紧贴宠物包围盒（4:5）的 TYPE_APPLICATION_OVERLAY 透明窗口 + 本地拦截的 WebView 页：
 *   页面从 APK assets 经 shouldInterceptRequest 以网关同源返回，复用 S7 的 IndexedDB `genzai-mobile-pet`
 *   缓存与动作图运行时（离线可动，不联网、不拿会话密钥）。
 * - 触摸由 [OverlayRootLayout] 接管：拖 = 移动窗口（安全区夹取）；轻点 = 本地摸摸；长按约 0.5 秒 = 快捷菜单（无常驻按钮）。
 * - 锁屏/熄屏：隐藏窗口 + 页面 suspend 停帧；解锁/亮屏且不在锁屏：显示 + resume。
 * - 收起：移除窗口并销毁 WebView（释放渲染），保留前台服务/通知（可展开）；关闭：停服务并清期望开关。
 * - 自愈（fix4）：用户期望开着且未收起时 START_STICKY + null intent/看门狗重建窗口；用户明确关闭后 overlayEnabled=false 不再复活。
 * - 不做开机自启：无 BOOT_COMPLETED；进程被杀后 isRunning() 真实为 false（随后由系统/回前台/自愈按期望重启）。
 */
class PetOverlayService : Service(), OverlayRootLayout.Listener {
    private lateinit var prefs: ShellPrefs
    private val handler = Handler(Looper.getMainLooper())
    private val windowManager: WindowManager get() = getSystemService(WindowManager::class.java)

    private var rootView: OverlayRootLayout? = null
    private var webView: WebView? = null
    private var layoutParams: WindowManager.LayoutParams? = null
    private var loadedOverlayUrl: String = ""

    private var screenInteractive = true
    private var hiddenForLock = false
    private var warnedPlaceholder = false
    private var foregroundStarted = false
    /** fix5：自定义悬浮菜单根视图（WindowManager overlay；不是 Dialog）。 */
    private var menuView: View? = null
    private var destroyed = false

    /** fix4：窗口看门狗——服务还活着但窗口被系统移除/丢失时重建；收起/锁定/用户关闭时不动。 */
    private val watchdog = object : Runnable {
        override fun run() {
            if (destroyed) return
            if (!prefs.overlayEnabled) return // 用户明确关闭：保持关闭，不再自愈
            if (!Settings.canDrawOverlays(this@PetOverlayService)) {
                prefs.overlayEnabled = false
                stopOverlay()
                return
            }
            if (prefs.overlayCollapsed) { scheduleWatchdog(); return } // 尊重收起
            if (!screenInteractive || isKeyguardLocked()) { hiddenForLock = true; scheduleWatchdog(); return }
            val root = rootView
            val wv = webView
            if (root == null || wv == null) {
                ensureOverlay()
            } else if (!root.isAttachedToWindow) {
                // 窗口被系统/异常移除：销毁残留渲染并按期望重建（仅当用户仍期望开着且未收起）。
                teardownOverlay()
                ensureOverlay()
            }
            scheduleWatchdog()
        }
    }
    private var watchdogScheduled = false

    private fun scheduleWatchdog(delayMs: Long = WATCHDOG_MS) {
        if (destroyed) return
        handler.removeCallbacks(watchdog)
        watchdogScheduled = true
        handler.postDelayed(watchdog, delayMs)
    }

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    screenInteractive = false
                    hideForLock()
                }
                Intent.ACTION_SCREEN_ON -> {
                    screenInteractive = true
                    if (!isKeyguardLocked()) showFromLock()
                }
                Intent.ACTION_USER_PRESENT -> {
                    screenInteractive = true
                    showFromLock()
                }
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        prefs = ShellPrefs(this)
        createNotificationChannel()
        registerScreenReceiver()
        screenInteractive = try {
            getSystemService(PowerManager::class.java)?.isInteractive != false
        } catch (_: Exception) { true }
        hiddenForLock = !screenInteractive || isKeyguardLocked()
        instance = this
        scheduleWatchdog()
    }

    /**
     * 返回值：
     *  - 用户明确关闭（ACTION_STOP）/权限撤销/前台启动失败 → START_NOT_STICKY 且 overlayEnabled=false（不再复活）；
     *  - 正常/收起/系统粘性重启（intent==null）→ START_STICKY（进程被回收后系统可重建；重建时尊重期望与收起状态）。
     */
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopOverlay()
            return START_NOT_STICKY
        }
        // 系统粘性重启传入 null intent，或补发 Intent 时：用户已明确关闭期望 → 不复活，直接收尾。
        if (!prefs.overlayEnabled) {
            try { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) } catch (_: Exception) {}
            foregroundStarted = false
            stopSelf()
            return START_NOT_STICKY
        }
        // 每次 startForegroundService 后都必须尽快 startForeground（5 秒内；这里立即）。
        if (!startAsForeground()) {
            prefs.overlayEnabled = false
            stopOverlay()
            return START_NOT_STICKY
        }
        if (!Settings.canDrawOverlays(this)) {
            // 权限在运行中被撤销/从未授予：不假装在运行，也不自愈。
            prefs.overlayEnabled = false
            stopOverlay()
            return START_NOT_STICKY
        }
        when (intent?.action) {
            ACTION_COLLAPSE -> setCollapsed(true)
            ACTION_EXPAND -> setCollapsed(false)
            ACTION_RELOAD -> reloadOverlayPage()
            ACTION_RELOAD_PREFS -> onPreferencesChanged()
            ACTION_START -> {
                // 用户从角色页/桥明确开启：展开显示（不沿用上次「收起」）。
                prefs.overlayCollapsed = false
                updateNotification()
                ensureOverlay()
            }
            else -> {
                // 系统粘性重启（intent==null）或普通启动/自愈：尊重期望与收起状态，绝不擅自展开/关闭。
                updateNotification()
                if (!prefs.overlayCollapsed) ensureOverlay()
            }
        }
        scheduleWatchdog()
        return START_STICKY
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // 横竖屏/分辨率/字体缩放变化：重算窗口尺寸并夹回安全区。
        applyWindowSizeAndClamp()
    }

    override fun onDestroy() {
        destroyed = true
        handler.removeCallbacksAndMessages(null)
        dismissQuickMenu()
        try { unregisterReceiver(screenReceiver) } catch (_: Exception) {}
        teardownOverlay()
        try { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) } catch (_: Exception) {}
        foregroundStarted = false
        if (instance === this) instance = null
        super.onDestroy()
    }

    /**
     * 回前台/自愈检查：用户期望开着且未收起，但窗口不在（服务在跑）→ 立即重建；
     * 收起状态只确保通知/服务在，不擅自恢复窗口。
     */
    fun healIfNeeded() {
        if (destroyed) return
        if (!prefs.overlayEnabled) return
        if (!Settings.canDrawOverlays(this)) return
        if (prefs.overlayCollapsed) { updateNotification(); return }
        if (isKeyguardLocked() || !screenInteractive) { hiddenForLock = true; return }
        val root = rootView
        if (root == null || webView == null) {
            ensureOverlay()
        } else if (!root.isAttachedToWindow) {
            teardownOverlay()
            ensureOverlay()
        } else {
            try { root.visibility = View.VISIBLE } catch (_: Exception) {}
        }
        updateNotification()
        scheduleWatchdog()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    // ── 通知 ────────────────────────────────────────────────────────────────

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        try {
            val mgr = getSystemService(NotificationManager::class.java) ?: return
            if (mgr.getNotificationChannel(CHANNEL_ID) != null) return
            val channel = NotificationChannel(CHANNEL_ID, "悬浮桌宠", NotificationManager.IMPORTANCE_LOW)
            channel.description = "悬浮桌宠运行时的常驻通知（可收起 / 关闭 / 回 App）"
            channel.setShowBadge(false)
            channel.enableVibration(false)
            channel.setSound(null, null)
            channel.lockscreenVisibility = Notification.VISIBILITY_SECRET
            mgr.createNotificationChannel(channel)
        } catch (_: Exception) {}
    }

    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this, REQ_OPEN,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val collapsed = prefs.overlayCollapsed
        val toggleAction = if (collapsed) ACTION_EXPAND else ACTION_COLLAPSE
        val toggle = PendingIntent.getService(
            this, REQ_TOGGLE,
            Intent(this, PetOverlayService::class.java).setAction(toggleAction),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val close = PendingIntent.getService(
            this, REQ_CLOSE,
            Intent(this, PetOverlayService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val text = when {
            collapsed -> "已收起（不占屏幕、不渲染）· 可展开或关闭"
            PetOverlayState.overlayMode == "placeholder" -> "ta 在运行 · 手机里还没缓存素材，回 App 的桌宠页保存一次"
            else -> "ta 正在其他应用上层陪着你 · 手机本地"
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_pet)
            .setContentTitle("悬浮桌宠")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, if (collapsed) "展开" else "收起", toggle)
            .addAction(0, "关闭", close)
            .addAction(0, "回 App", open)
            .build()
    }

    private fun startAsForeground(): Boolean {
        return try {
            val n = buildNotification()
            if (Build.VERSION.SDK_INT >= 34) {
                ServiceCompat.startForeground(this, NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                ServiceCompat.startForeground(this, NOTIF_ID, n, 0)
            }
            foregroundStarted = true
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun updateNotification() {
        if (!foregroundStarted) return
        try { getSystemService(NotificationManager::class.java)?.notify(NOTIF_ID, buildNotification()) } catch (_: Exception) {}
    }

    // ── 生命周期/锁屏 ────────────────────────────────────────────────────────

    private fun registerScreenReceiver() {
        try {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_USER_PRESENT)
            }
            ContextCompat.registerReceiver(this, screenReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        } catch (_: Exception) {}
    }

    private fun isKeyguardLocked(): Boolean = try {
        getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true
    } catch (_: Exception) { false }

    private fun hideForLock() {
        hiddenForLock = true
        dismissQuickMenu()
        try { rootView?.visibility = View.GONE } catch (_: Exception) {}
        evaluate("try{window.__genzaiOverlay&&window.__genzaiOverlay.suspend()}catch(e){}")
    }

    private fun showFromLock() {
        if (prefs.overlayCollapsed) return
        if (isKeyguardLocked() || !screenInteractive) return
        hiddenForLock = false
        if (!ensureOverlay()) return
        try { rootView?.visibility = View.VISIBLE } catch (_: Exception) {}
        evaluate("try{window.__genzaiOverlay&&window.__genzaiOverlay.resume()}catch(e){}")
        updateNotification()
    }

    private fun setCollapsed(collapsed: Boolean) {
        prefs.overlayCollapsed = collapsed
        if (collapsed) teardownOverlay() else ensureOverlay()
        updateNotification()
    }

    private fun stopOverlay() {
        prefs.overlayEnabled = false
        prefs.overlayCollapsed = false
        try { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) } catch (_: Exception) {}
        foregroundStarted = false
        stopSelf()
    }

    // ── 悬浮窗口 ─────────────────────────────────────────────────────────────

    private fun overlayUrl(): String {
        val base = prefs.baseUrl?.trim()?.trimEnd('/')
        return if (!base.isNullOrEmpty() && base.startsWith("http://")) {
            "$base$OVERLAY_PATH_PREFIX$OVERLAY_INDEX"
        } else {
            "http://genzai-overlay.invalid$OVERLAY_PATH_PREFIX$OVERLAY_INDEX"
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).roundToInt()

    private fun computeSafeBounds(): OverlayGeometry.RectI {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                val metrics = windowManager.maximumWindowMetrics
                val b = metrics.bounds
                val insets = metrics.windowInsets.getInsetsIgnoringVisibility(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
                )
                val l = b.left + insets.left
                val t = b.top + insets.top
                val r = b.right - insets.right
                val bo = b.bottom - insets.bottom
                if (r - l > 0 && bo - t > 0) return OverlayGeometry.RectI(l, t, r, bo)
            } catch (_: Exception) {}
        }
        val dm = DisplayMetrics()
        try {
            @Suppress("DEPRECATION")
            windowManager.defaultDisplay.getRealMetrics(dm)
        } catch (_: Exception) {}
        val w = if (dm.widthPixels > 0) dm.widthPixels else resources.displayMetrics.widthPixels
        val h = if (dm.heightPixels > 0) dm.heightPixels else resources.displayMetrics.heightPixels
        val m = dp(8)
        val top = dp(28)
        val l = m
        val t = top
        val r = w - m
        val bo = h - dp(28)
        return if (r - l > 0 && bo - t > 0) OverlayGeometry.RectI(l, t, r, bo) else OverlayGeometry.RectI(0, 0, w, h)
    }

    /** @return true 表示窗口现在可见可用。 */
    private fun ensureOverlay(): Boolean {
        if (prefs.overlayCollapsed) return false
        if (!Settings.canDrawOverlays(this)) return false
        if (isKeyguardLocked() || !screenInteractive) {
            hiddenForLock = true
            return false
        }
        if (rootView == null || webView == null) {
            if (!createOverlayView()) return false
        }
        hiddenForLock = false
        try { rootView?.visibility = View.VISIBLE } catch (_: Exception) {}
        return true
    }

    private fun createOverlayView(): Boolean {
        val density = resources.displayMetrics.density
        val (w, h) = OverlayGeometry.windowPx(prefs.overlaySize, density)
        val safe = computeSafeBounds()
        val savedX = prefs.overlayX
        val savedY = prefs.overlayY
        val pos = if (savedX >= 0 && savedY >= 0) OverlayGeometry.clamp(savedX, savedY, w, h, safe)
        else OverlayGeometry.defaultPosition(w, h, safe)
        val lp = WindowManager.LayoutParams(
            w, h,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = pos.first
            y = pos.second
            title = "GenzaiPetOverlay"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                try { fitInsetsTypes = 0 } catch (_: Exception) {}
            }
        }

        val root = OverlayRootLayout(this, this)
        root.setBackgroundColor(Color.TRANSPARENT)
        root.setOrigin(lp.x, lp.y)

        val wv = WebView(this)
        configureWebView(wv)
        // fix4：不再往窗口里加常驻「⋯」按钮；整个窗口只画宠物，长按 ~0.5 秒由根容器打开快捷菜单。
        root.addView(wv, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))

        return try {
            windowManager.addView(root, lp)
            rootView = root
            webView = wv
            layoutParams = lp
            root.visibility = if (hiddenForLock) View.GONE else View.VISIBLE
            val url = overlayUrl()
            loadedOverlayUrl = url
            wv.loadUrl(url)
            true
        } catch (_: Exception) {
            try { wv.destroy() } catch (_: Exception) {}
            try { windowManager.removeViewImmediate(root) } catch (_: Exception) {}
            rootView = null
            webView = null
            layoutParams = null
            false
        }
    }

    private fun configureWebView(wv: WebView) {
        wv.setBackgroundColor(Color.TRANSPARENT)
        wv.isFocusable = false
        wv.isFocusableInTouchMode = false
        wv.isClickable = false
        wv.isLongClickable = false
        wv.setOnLongClickListener { true }
        try {
            val s = wv.settings
            s.javaScriptEnabled = true
            s.domStorageEnabled = true
            s.allowFileAccess = false
            s.allowContentAccess = false
            s.setSupportZoom(false)
            s.builtInZoomControls = false
            s.displayZoomControls = false
            s.mediaPlaybackRequiresUserGesture = false
            s.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            s.javaScriptCanOpenWindowsAutomatically = false
            s.setSupportMultipleWindows(false)
            s.setGeolocationEnabled(false)
            s.loadsImagesAutomatically = true
            s.cacheMode = WebSettings.LOAD_NO_CACHE
            s.textZoom = 100
            s.userAgentString = s.userAgentString + " GenzaiOverlay/" + BuildConfig.VERSION_NAME
        } catch (_: Exception) {}
        try { wv.addJavascriptInterface(OverlayHost(), "GenzaiOverlayHost") } catch (_: Exception) {}
        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                return interceptOverlayRequest(request?.url?.scheme, request?.url?.path)
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean = true

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = true

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                // 渲染进程被系统回收：不谎报在运行，主线程重建窗口里的 WebView。
                handler.post {
                    if (destroyed) return@post
                    rebuildWebViewAfterCrash()
                }
                return true
            }
        }
    }

    /** 只允许 `/__genzai_overlay/<白名单文件>`，且只从 APK assets/overlay 返回；其余一律 403。 */
    private fun interceptOverlayRequest(scheme: String?, path: String?): WebResourceResponse {
        fun deny(): WebResourceResponse = WebResourceResponse(
            "text/plain", "utf-8", 403, "Blocked",
            mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0)),
        )
        if (scheme != "http" || path == null || !path.startsWith(OVERLAY_PATH_PREFIX)) return deny()
        val name = path.substring(OVERLAY_PATH_PREFIX.length)
        if (name.isEmpty() || name.contains('/') || name.contains('\\') || name.contains("..")) return deny()
        val mime = OVERLAY_ASSETS[name] ?: return deny()
        return try {
            val bytes = assets.open("overlay/$name").use { it.readBytes() }
            WebResourceResponse(
                mime, "utf-8", 200, "OK",
                mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff"),
                ByteArrayInputStream(bytes),
            )
        } catch (_: Exception) {
            WebResourceResponse(
                "text/plain", "utf-8", 404, "Not Found",
                mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0)),
            )
        }
    }

    private fun evaluate(script: String) {
        try { webView?.evaluateJavascript(script, null) } catch (_: Exception) {}
    }

    private fun teardownOverlay() {
        dismissQuickMenu()
        val wv = webView
        val root = rootView
        webView = null
        rootView = null
        layoutParams = null
        loadedOverlayUrl = ""
        PetOverlayState.overlayMode = "off"
        PetOverlayState.overlayNote = ""
        if (wv != null) {
            try { wv.evaluateJavascript("try{window.__genzaiOverlay&&window.__genzaiOverlay.suspend()}catch(e){}", null) } catch (_: Exception) {}
            try { wv.onPause() } catch (_: Exception) {}
        }
        if (root != null) {
            try { windowManager.removeViewImmediate(root) } catch (_: Exception) {}
        }
        if (wv != null) {
            // 给 suspend 一点时间跑完（释放 video/blob/计时器），随后销毁 WebView 释放渲染进程内存。
            handler.postDelayed({
                try { wv.stopLoading() } catch (_: Exception) {}
                try { wv.destroy() } catch (_: Exception) {}
            }, 180L)
        }
    }

    private fun rebuildWebViewAfterCrash() {
        teardownOverlay()
        if (!hiddenForLock && !prefs.overlayCollapsed) ensureOverlay()
    }

    private fun reattachOverlayAtCurrentBase() {
        if (webView == null || rootView == null) return
        val url = overlayUrl()
        if (url == loadedOverlayUrl) return
        loadedOverlayUrl = url
        try { webView?.loadUrl(url) } catch (_: Exception) {}
    }

    private fun reloadOverlayPage() {
        val wv = webView
        if (wv != null) {
            val url = overlayUrl()
            loadedOverlayUrl = url
            try { wv.loadUrl(url) } catch (_: Exception) {}
        } else if (!prefs.overlayCollapsed) {
            ensureOverlay()
        }
    }

    private fun applyWindowSizeAndClamp() {
        val lp = layoutParams ?: return
        val root = rootView ?: return
        val density = resources.displayMetrics.density
        val (w, h) = OverlayGeometry.windowPx(prefs.overlaySize, density)
        val safe = computeSafeBounds()
        var changed = false
        if (lp.width != w || lp.height != h) { lp.width = w; lp.height = h; changed = true }
        val pos = OverlayGeometry.clamp(lp.x, lp.y, w, h, safe)
        if (pos.first != lp.x || pos.second != lp.y) { lp.x = pos.first; lp.y = pos.second; changed = true }
        root.setOrigin(lp.x, lp.y)
        if (changed) {
            try { windowManager.updateViewLayout(root, lp) } catch (_: Exception) {}
        }
    }

    // ── 供桥/Activity 调用（主线程） ─────────────────────────────────────────

    fun onPreferencesChanged() {
        if (destroyed) return
        applyWindowSizeAndClamp()
        // 减少动态/自动活动变化：让页面重新读取偏好并重建本地引擎（同源拦截，离线可重载）。
        evaluate("try{window.location.reload()}catch(e){}")
    }

    fun onAssetsChanged() {
        if (destroyed) return
        evaluate("try{window.location.reload()}catch(e){}")
    }

    /** P72-S8-fix：主页面把新的公开素材字节写进原生共享缓存后，通知悬浮页去抖重读（占位→自动开始播）。 */
    fun onAssetsUpdated() {
        if (destroyed) return
        handler.post { evaluate("try{window.__genzaiOverlay&&window.__genzaiOverlay.assetUpdated()}catch(e){}") }
    }

    fun onBaseUrlChanged() {
        if (destroyed) return
        handler.post { reattachOverlayAtCurrentBase() }
    }

    // ── 触摸/菜单（OverlayRootLayout.Listener） ──────────────────────────────

    override fun onDragStart() {
        // 起点由 OverlayRootLayout 在 ACTION_DOWN 时记录；这里无需额外动作。
    }

    override fun onDragTo(x: Int, y: Int) {
        val lp = layoutParams ?: return
        val root = rootView ?: return
        val safe = computeSafeBounds()
        val pos = OverlayGeometry.clamp(x, y, lp.width, lp.height, safe)
        if (pos.first == lp.x && pos.second == lp.y) return
        lp.x = pos.first
        lp.y = pos.second
        root.setOrigin(lp.x, lp.y)
        try { windowManager.updateViewLayout(root, lp) } catch (_: Exception) {}
    }

    override fun onDragEnd() {
        val lp = layoutParams ?: return
        prefs.overlayX = lp.x
        prefs.overlayY = lp.y
    }

    override fun onTap() {
        evaluate("try{window.__genzaiOverlay&&window.__genzaiOverlay.tap()}catch(e){}")
    }

    override fun onLongPress() {
        showQuickMenu()
    }

    private fun openApp() {
        try {
            startActivity(
                Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            )
        } catch (_: Exception) {}
    }

    /** fix5：关闭快捷菜单（只移除菜单自己的 overlay 窗口；绝不动宠物窗口/服务）。 */
    private fun dismissQuickMenu() {
        val view = menuView
        menuView = null
        if (view != null) {
            try { windowManager.removeViewImmediate(view) } catch (_: Exception) {}
        }
    }

    /** 菜单动作统一入口：先应用偏好（关闭除外）/移除菜单窗口，再按动作语义执行；任何异常都不带崩服务。 */
    private fun handleMenuAction(action: OverlayMenuModel.Action, applyChoice: () -> Unit) {
        try { if (action != OverlayMenuModel.Action.CLOSE) applyChoice() } catch (_: Exception) {}
        dismissQuickMenu()
        try {
            when (action) {
                OverlayMenuModel.Action.BACK_TO_APP -> openApp()
                OverlayMenuModel.Action.DONE -> { /* 只应用偏好，保持悬浮 */ }
                OverlayMenuModel.Action.COLLAPSE -> {
                    setCollapsed(true)
                    try { Toast.makeText(this, "已收起；通知里可以展开或关闭", Toast.LENGTH_SHORT).show() } catch (_: Exception) {}
                }
                OverlayMenuModel.Action.CLOSE -> stopOverlay()
            }
        } catch (_: Exception) { /* 动作异常不能带崩服务；关闭失败时宠物窗口仍在 */ }
    }

    /**
     * fix5：可靠的自定义悬浮菜单（**不是系统对话框**，不用 Dialog 窗口令牌）。
     * 用 WindowManager.addView 加一个独立的 TYPE_APPLICATION_OVERLAY 全屏根（半透明遮罩 + 居中面板），
     * 自己处理触摸/返回键/关闭；打开/关闭都只动菜单自己的窗口，不触碰宠物窗口与前台服务。
     * 任何构建或 addView 异常都在这里 catch（菜单打不开时宠物仍在，服务不崩）。
     */
    private fun showQuickMenu() {
        if (destroyed) return
        if (menuView != null) return
        try {
            if (!Settings.canDrawOverlays(this)) return
            val pad = dp(20)
            val panelWidth = Math.min(dp(320), (computeSafeBounds().width - dp(32)).coerceAtLeast(dp(220)))
            val panel = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(pad, dp(16), pad, dp(14))
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dp(16).toFloat()
                    setColor(Color.rgb(250, 251, 253))
                }
                isClickable = true
                setOnClickListener { /* 吃掉面板内空白点击，不传到遮罩 */ }
            }
            panel.addView(TextView(this).apply {
                text = "桌宠"
                textSize = 18f
                setTextColor(Color.rgb(27, 31, 36))
                setPadding(0, 0, 0, dp(4))
            })
            panel.addView(Button(this).apply {
                text = "回 App（角色页 → 桌宠）"
                isAllCaps = false
                textSize = 14f
                setOnClickListener {
                    try { handleMenuAction(OverlayMenuModel.Action.BACK_TO_APP) {} } catch (_: Exception) { dismissQuickMenu() }
                }
            })
            val sizeRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val sizeLabel = TextView(this).apply { text = "大小"; textSize = 15f; setTextColor(Color.rgb(27, 31, 36)) }
            val group = RadioGroup(this).apply { orientation = RadioGroup.HORIZONTAL }
            val buttons = HashMap<String, RadioButton>()
            for ((value, label) in OverlayMenuModel.SIZE_LABELS) {
                val rb = RadioButton(this).apply {
                    id = View.generateViewId()
                    text = label
                    textSize = 14f
                    tag = value
                    setTextColor(Color.rgb(27, 31, 36))
                }
                buttons[value] = rb
                group.addView(rb)
            }
            group.check(buttons[OverlayGeometry.normalizeSize(prefs.overlaySize)]?.id ?: buttons["m"]!!.id)
            sizeRow.addView(sizeLabel, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 0.3f))
            sizeRow.addView(group, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 0.7f))
            panel.addView(sizeRow)
            val reduce = CheckBox(this).apply {
                text = "减少动态（只显示静态样子）"
                textSize = 14f
                isChecked = prefs.overlayReduceMotion
                setTextColor(Color.rgb(30, 34, 40))
            }
            val auto = CheckBox(this).apply {
                text = "自动活动（手机本地自己动）"
                textSize = 14f
                isChecked = prefs.overlayAutoActivity
                setTextColor(Color.rgb(30, 34, 40))
            }
            panel.addView(reduce)
            panel.addView(auto)
            val applyChoice: () -> Unit = {
                val chosen = group.checkedRadioButtonId
                val picked = buttons.entries.firstOrNull { it.value.id == chosen }?.key ?: prefs.overlaySize
                val choice = OverlayMenuModel.normalizeChoice(picked, reduce.isChecked, auto.isChecked)
                val oldSize = prefs.overlaySize
                val oldReduce = prefs.overlayReduceMotion
                val oldAuto = prefs.overlayAutoActivity
                prefs.overlaySize = choice.size
                prefs.overlayReduceMotion = choice.reduceMotion
                prefs.overlayAutoActivity = choice.autoActivity
                if (oldSize != choice.size) applyWindowSizeAndClamp()
                if (oldReduce != choice.reduceMotion || oldAuto != choice.autoActivity) {
                    evaluate("try{window.location.reload()}catch(e){}")
                }
            }
            val actionRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
            for ((index, label) in OverlayMenuModel.buttonLabels().withIndex()) {
                actionRow.addView(Button(this).apply {
                    text = label
                    isAllCaps = false
                    textSize = 13f
                    minWidth = 0
                    minimumWidth = 0
                    setPadding(dp(4), 0, dp(4), 0)
                    if (index == 2) setTextColor(Color.rgb(180, 35, 24))
                    setOnClickListener {
                        try { handleMenuAction(OverlayMenuModel.actionForButton(index), applyChoice) } catch (_: Exception) { dismissQuickMenu() }
                    }
                }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            }
            panel.addView(actionRow)
            // 全屏遮罩根：点空白关闭；自己处理 Back 键；不会把触摸传给下面的 App/宠物窗口。
            val root = FrameLayout(this).apply {
                setBackgroundColor(Color.argb(64, 0, 0, 0))
                isFocusable = true
                isFocusableInTouchMode = true
                setOnClickListener { dismissQuickMenu() }
                setOnKeyListener { _, keyCode, event ->
                    if (keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) { dismissQuickMenu(); true } else false
                }
            }
            root.addView(panel, FrameLayout.LayoutParams(panelWidth, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
            val lp = WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            ).apply {
                gravity = Gravity.TOP or Gravity.START
                title = "GenzaiPetMenu"
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) { try { fitInsetsTypes = 0 } catch (_: Exception) {} }
            }
            windowManager.addView(root, lp)
            menuView = root
            try { root.requestFocus() } catch (_: Exception) {}
        } catch (_: Exception) {
            // 菜单打不开（权限被撤销/BadToken/OOM 等）：清掉可能的半成品，但绝不停止服务、绝不销毁宠物窗口。
            dismissQuickMenu()
        }
    }

    // ── 悬浮页宿主桥（只给公开清单/本地偏好/回报，无密钥） ────────────────────

    inner class OverlayHost {
        @JavascriptInterface
        fun getManifest(): String = try { PetOverlayStore.readManifest(applicationContext) } catch (_: Exception) { "" }

        /** P72-S8-fix：原生共享缓存元数据 `{ok:true,assets:{id:{id,mime,size,sha256,at}}}`（无字节/路径/密钥）。 */
        @JavascriptInterface
        fun listAssets(): String = try { PetOverlayAssets.list(applicationContext).toString() } catch (_: Exception) { "{\"ok\":false,\"assets\":{}}" }

        /** 读原生共享缓存里的公开素材原始字节（base64；id 白名单/≤2MB；不存在或非法返回 ""）。 */
        @JavascriptInterface
        fun readAsset(id: String?): String = try { PetOverlayAssets.readBase64(applicationContext, id) } catch (_: Exception) { "" }

        /** loader 发现原生字节 sha/size 与公开清单不符时调用：删掉坏缓存条目（只允许合法 id）。 */
        @JavascriptInterface
        fun deleteAsset(id: String?): Boolean = try { PetOverlayAssets.delete(applicationContext, id) } catch (_: Exception) { false }

        @JavascriptInterface
        fun getPreferences(): String = try {
            JSONObject()
                .put("size", prefs.overlaySize)
                .put("reduceMotion", prefs.overlayReduceMotion)
                .put("autoActivity", prefs.overlayAutoActivity)
                .toString()
        } catch (_: Exception) { "{}" }

        @JavascriptInterface
        fun report(json: String?) {
            PetOverlayState.applyReport(json)
            val mode = PetOverlayState.overlayMode
            if (mode == "placeholder" && !warnedPlaceholder) {
                warnedPlaceholder = true
                handler.post {
                    try {
                        Toast.makeText(applicationContext, "手机里还没缓存 ta 的素材，回 App 的「桌宠」页联网保存一次", Toast.LENGTH_LONG).show()
                    } catch (_: Exception) {}
                }
            }
            handler.post { updateNotification() }
        }
    }

    companion object {
        private const val CHANNEL_ID = "genzai_pet_overlay"
        private const val NOTIF_ID = 72081
        private const val REQ_OPEN = 72081
        private const val REQ_TOGGLE = 72082
        private const val REQ_CLOSE = 72083

        const val ACTION_STOP = "ai.genzai.mobile.action.OVERLAY_STOP"
        const val ACTION_START = "ai.genzai.mobile.action.OVERLAY_START"
        const val ACTION_COLLAPSE = "ai.genzai.mobile.action.OVERLAY_COLLAPSE"
        const val ACTION_EXPAND = "ai.genzai.mobile.action.OVERLAY_EXPAND"
        const val ACTION_RELOAD = "ai.genzai.mobile.action.OVERLAY_RELOAD"
        const val ACTION_RELOAD_PREFS = "ai.genzai.mobile.action.OVERLAY_RELOAD_PREFS"
        private const val WATCHDOG_MS = 8000L

        const val OVERLAY_PATH_PREFIX = "/__genzai_overlay/"
        private const val OVERLAY_INDEX = "index.html"

        /** 悬浮页能拿到的 APK assets 文件白名单（其余路径 403）。 */
        val OVERLAY_ASSETS: Map<String, String> = mapOf(
            "index.html" to "text/html",
            "overlay.css" to "text/css",
            "overlay-core.js" to "text/javascript",
            "overlay.js" to "text/javascript",
            "playback-tempo.js" to "text/javascript",
            "pet-tempo.js" to "text/javascript",
            "pet-cache.js" to "text/javascript",
            "pet-sync.js" to "text/javascript",
            "pet-asset-loader.js" to "text/javascript",
            "motion-graph.js" to "text/javascript",
            "pet-motion.js" to "text/javascript",
            "pet-player.js" to "text/javascript",
            "ui.js" to "text/javascript",
        )

        /** 服务进程活着且 onCreate 过后才非空；被系统杀掉后随进程消失（不能拿开关冒充）。 */
        @Volatile
        var instance: PetOverlayService? = null
            private set

        fun isRunning(): Boolean = instance != null

        /**
         * P72-S8-fix4 自愈入口（MainActivity.onResume / 网络恢复时调用）：
         *  - 只有「用户期望开着」才动作；明确关闭（overlayEnabled=false）绝不重启；
         *  - 收起状态（overlayCollapsed=true）只保证服务/通知在，不擅自把窗口展开；
         *  - 服务不在且已授权 → startForegroundService；服务在跑但窗口丢/没建 → 主线程 healIfNeeded() 重建；
         *  - 未授权/Activity 不在前台导致 FGS 启动被系统拒绝 → 静默忽略（真机状态仍由 getStatus 如实回报）。
         */
        fun ensureAliveIfWanted(context: Context) {
            try {
                val ctx = context.applicationContext
                val prefs = ShellPrefs(ctx)
                if (!prefs.overlayEnabled) return
                if (!Settings.canDrawOverlays(ctx)) return
                val running = instance
                if (running == null) {
                    try {
                        ContextCompat.startForegroundService(ctx, Intent(ctx, PetOverlayService::class.java))
                    } catch (_: Exception) { /* 后台启动限制/OEM 拦截：不违背用户意愿，也不谎报运行中 */ }
                } else {
                    running.handler.post { running.healIfNeeded() }
                }
            } catch (_: Exception) {}
        }

        /** 桥/Activity 用：停服务（未运行则只做无害 stopService）。 */
        fun stopNow(context: Context) {
            val ctx = context.applicationContext
            val running = instance
            if (running != null) {
                try {
                    running.startService(Intent(ctx, PetOverlayService::class.java).setAction(ACTION_STOP))
                } catch (_: Exception) {
                    try { running.stopSelf() } catch (_: Exception) {}
                }
            } else {
                try { ctx.stopService(Intent(ctx, PetOverlayService::class.java)) } catch (_: Exception) {}
            }
        }
    }
}
