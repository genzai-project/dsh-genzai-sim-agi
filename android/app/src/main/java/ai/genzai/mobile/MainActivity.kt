package ai.genzai.mobile

import android.app.DownloadManager
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Intent
import android.content.res.Configuration
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.MediaStore
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.ImageButton
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.isVisible
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import android.util.Base64

/**
 * GENZAI 安卓壳（P57-R6/R7/R8）：一个 WebView 显示电脑上的手机端页面。
 * 这里只做壳：首启地址、导航白名单、返回键、文件选择、下载、系统锁、自更新入口。
 * 她的房间的界面在网页里（阶段四重做），壳不接管。
 */
class MainActivity : AppCompatActivity() {
    private lateinit var prefs: ShellPrefs
    private lateinit var webView: WebView
    private lateinit var loadingView: TextView
    private lateinit var setupView: android.view.View
    private lateinit var lockView: android.view.View
    private lateinit var errorView: android.view.View
    private lateinit var settingsButton: ImageButton
    private lateinit var endpointInput: EditText
    private lateinit var setupError: TextView
    private lateinit var errorDetail: TextView
    private lateinit var lockHint: TextView
    private lateinit var unlockButton: Button
    private lateinit var credentialButton: Button
    private lateinit var skipLockButton: Button
    private lateinit var disableLockButton: Button

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var credentialCallback: ((Boolean) -> Unit)? = null
    private var authenticating = false
    private var unlocked = false
    private var webViewLoaded = false
    private var loadedBase: String? = null
    private var lastStopAt = 0L
    private var updateChecked = false
    private var pageHadError = false
    // P65-R18-fix26：双地址自动切换（局域网优先，探测不通再切出门地址）。
    private val handler = Handler(Looper.getMainLooper())
    private var autoSwitchRunnable: Runnable? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    // P72-S8：角色页「桌宠」原生悬浮桥（只回白名单字段；主页仍只走网关白名单）。
    private lateinit var petBridge: PetOverlayBridge

    // P65-R12：GenzaiShell.saveFile 桥（分块写「下载/GENZAI」；不加权限、不动导航白名单）。
    private var saveStream: OutputStream? = null
    private var saveUri: Uri? = null
    private var saveFile: File? = null
    private var saveName = ""
    private var saveMime = ""
    private var saveDeclaredBytes = 0L
    private var saveWrittenBytes = 0L
    private val saveLock = Any()
    private val saveMaxBytes = 32L * 1024 * 1024
    private val saveMimeAllow = setOf(
        "image/png", "image/jpeg", "image/webp", "image/gif",
        "video/mp4", "video/webm",
        "audio/mpeg", "audio/wav", "audio/mp4",
    )

    private val filePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = fileCallback
        fileCallback = null
        if (callback == null) return@registerForActivityResult
        val data = result.data
        val uris: Array<Uri>? = when {
            result.resultCode != RESULT_OK || data == null -> null
            data.clipData != null -> {
                val clip = data.clipData!!
                Array(clip.itemCount) { clip.getItemAt(it).uri }
            }
            data.data != null -> arrayOf(data.data!!)
            else -> null
        }
        callback.onReceiveValue(uris)
    }

    private val credentialLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = credentialCallback
        credentialCallback = null
        callback?.invoke(result.resultCode == RESULT_OK)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = ShellPrefs(this)
        setContentView(R.layout.activity_main)
        bindViews()
        configureWebView()
        applySystemBars()
        registerNetworkAutoSwitch()

        if (prefs.lanUrl.isNullOrEmpty() && prefs.remoteUrl.isNullOrEmpty()) {
            showSetup()
        } else if (prefs.lockEnabled) {
            showLock()
        } else {
            enterShell()
            loadGateway()
        }
    }

    override fun onStart() {
        super.onStart()
        if (prefs.lanUrl.isNullOrEmpty() && prefs.remoteUrl.isNullOrEmpty()) return
        if (lastStopAt > 0 && !authenticating && unlocked) {
            val awayMs = SystemClock.elapsedRealtime() - lastStopAt
            lastStopAt = 0
            if (prefs.lockEnabled && awayMs > RELOCK_AFTER_MS) showLock()
        }
    }

    override fun onStop() {
        if (!authenticating && unlocked) lastStopAt = SystemClock.elapsedRealtime()
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        val base = prefs.baseUrl
        if (unlocked && !base.isNullOrEmpty() && loadedBase != null && base != loadedBase) {
            loadGateway()
        }
        // P72-S8-fix4：回前台时自愈——用户期望开着且未收起、服务/窗口不在就自动恢复（明确关闭/收起不违背）。
        try { PetOverlayService.ensureAliveIfWanted(this) } catch (_: Exception) {}
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        try {
            val cm = getSystemService(ConnectivityManager::class.java)
            networkCallback?.let { cm?.unregisterNetworkCallback(it) }
        } catch (_: Exception) {}
        networkCallback = null
        super.onDestroy()
    }

    // ── 视图与外壳 ─────────────────────────────────────────────────────────

    private fun bindViews() {
        webView = findViewById(R.id.webView)
        loadingView = findViewById(R.id.loadingView)
        setupView = findViewById(R.id.setupView)
        lockView = findViewById(R.id.lockView)
        errorView = findViewById(R.id.errorView)
        settingsButton = findViewById(R.id.settingsButton)
        endpointInput = findViewById(R.id.endpointInput)
        setupError = findViewById(R.id.setupError)
        errorDetail = findViewById(R.id.errorDetail)
        lockHint = findViewById(R.id.lockHint)
        unlockButton = findViewById(R.id.unlockButton)
        credentialButton = findViewById(R.id.credentialButton)
        skipLockButton = findViewById(R.id.skipLockButton)
        disableLockButton = findViewById(R.id.disableLockButton)

        findViewById<Button>(R.id.pasteButton).setOnClickListener { pasteFromClipboard() }
        findViewById<Button>(R.id.connectButton).setOnClickListener { saveEndpoint() }
        findViewById<Button>(R.id.retryButton).setOnClickListener { retryLoad() }
        findViewById<Button>(R.id.changeAddressButton).setOnClickListener { showSetup() }
        unlockButton.setOnClickListener { startUnlock() }
        credentialButton.setOnClickListener { launchDeviceCredential() }
        skipLockButton.setOnClickListener {
            toast("已仅本次进入；可在壳设置里关闭锁")
            enterShell()
            loadGateway()
        }
        disableLockButton.setOnClickListener {
            prefs.lockEnabled = false
            toast("锁已关闭（可在壳设置里重新打开）")
            enterShell()
            loadGateway()
        }
        settingsButton.setOnClickListener { openSettings() }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    setupView.isVisible -> confirmExit()
                    lockView.isVisible -> moveTaskToBack(true)
                    webView.canGoBack() -> webView.goBack()
                    else -> confirmExit()
                }
            }
        })
    }

    private fun applySystemBars() {
        val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        val bg = ContextCompat.getColor(this, R.color.bg)
        window.statusBarColor = bg
        window.navigationBarColor = bg
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !night
        controller.isAppearanceLightNavigationBars = !night
    }

    private fun configureWebView() {
        val settings = webView.settings
        settings.javaScriptEnabled = true
        // P57-R18-fix2：给网页一个可识别的壳标记（以后「我的」页可据此显示 App 专属入口）。
        settings.userAgentString = settings.userAgentString + " GenzaiShell/" + BuildConfig.VERSION_NAME
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.loadsImagesAutomatically = true
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.setSupportMultipleWindows(false)
        settings.mediaPlaybackRequiresUserGesture = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.setGeolocationEnabled(false)
        settings.textZoom = 100
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
        webView.setBackgroundColor(ContextCompat.getColor(this, R.color.bg))
        // P72-S8：主 WebView 才注入悬浮桥（只暴露状态/开关/偏好/公开清单同步；无密钥/路径/正文）。
        petBridge = PetOverlayBridge(this)

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                petBridge.notePageUrl(url)
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return true
                if (GatewayPolicy.isGateway(url, prefs.baseUrl)) return false
                toast("只允许连接你配置的那台电脑；这个链接已拦下")
                return true
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?,
            ): WebResourceResponse? {
                val url = request?.url?.toString() ?: return null
                val scheme = request.url.scheme?.lowercase()
                if (scheme != "http" && scheme != "https") return null
                if (GatewayPolicy.isGateway(url, prefs.baseUrl)) return null
                return WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    403,
                    "Blocked",
                    mapOf("cache-control" to "no-store"),
                    ByteArrayInputStream(ByteArray(0)),
                )
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                loadingView.isVisible = false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                loadingView.isVisible = false
                if (pageHadError) return
                prefs.clearInitialUrl()
                errorView.isVisible = false
                webView.isVisible = true
                maybeCheckUpdate()
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?,
            ) {
                if (request?.isForMainFrame == true) {
                    pageHadError = true
                    // P65-R18-fix34：局域网打不开时自动回退出门地址（只回退一次，远端再失败就显示错误页）。
                    val failed = loadedBase
                    val alt = if (prefs.autoSwitch && failed == prefs.lanUrl && !prefs.remoteUrl.isNullOrEmpty()) {
                        prefs.remoteUrl
                    } else {
                        null
                    }
                    if (!alt.isNullOrEmpty()) {
                        toast("局域网打不开，切到出门地址…")
                        handler.postDelayed({ loadBase(alt, true) }, 800)
                    } else {
                        showError(error?.description?.toString() ?: "网络异常")
                    }
                }
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                toast("网页进程被系统回收，正在重新打开")
                webView.postDelayed({ recreate() }, 400)
                return true
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = filePathCallback
                if (fileChooserParams == null) {
                    fileCallback = null
                    return false
                }
                return try {
                    filePicker.launch(fileChooserParams.createIntent())
                    true
                } catch (error: Exception) {
                    fileCallback = null
                    toast("打不开文件选择器：${error.message ?: "未知错误"}")
                    false
                }
            }
        }

        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            if (!GatewayPolicy.isGateway(url, prefs.baseUrl)) {
                toast("只允许从你配置的电脑下载")
                return@setDownloadListener
            }
            val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
            try {
                val request = DownloadManager.Request(Uri.parse(url))
                    .setMimeType(mimeType)
                    .setTitle(fileName)
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "GENZAI/$fileName")
                request.addRequestHeader("User-Agent", userAgent)
                getSystemService(DownloadManager::class.java).enqueue(request)
                toast("开始下载到「下载/GENZAI」")
            } catch (error: Exception) {
                toast("下载失败：${error.message ?: "未知错误"}")
            }
        }
        // P65-R12：只加这一个桥（存到手机）。来源/文件名/mime/总大小都在 SaveBridge 里校验；
        // 不新增权限、不动导航白名单/系统锁/更新通道。
        webView.addJavascriptInterface(SaveBridge(), "GenzaiShell")
        // P72-S8：角色页「桌宠」子页签的原生悬浮桥（getStatus/setOverlayEnabled/权限/共享缓存状态）。
        webView.addJavascriptInterface(petBridge, "GenzaiPetBridge")
    }

    // ── P65-R12：「存到手机」原生桥 ─────────────────────────────────────

    private fun saveNameAllowed(name: String): Boolean {
        if (name.isBlank() || name.length > 120 || name == "." || name == "..") return false
        if (name.contains('/') || name.contains('\\') || name.contains(':')) return false
        return name.none { it.code < 0x20 || it.code == 0x7f }
    }

    private fun saveJson(ok: Boolean, code: String = "", message: String = ""): String = try {
        JSONObject().put("ok", ok).put("code", code).put("message", message).toString()
    } catch (_: Exception) {
        if (ok) "{\"ok\":true}" else "{\"ok\":false,\"code\":\"BRIDGE\",\"message\":\"保存失败\"}"
    }

    /** 打开保存目标：Android 10+ MediaStore Downloads + RELATIVE_PATH；26–28 旧外部目录。 */
    private fun openSaveTarget(name: String, mime: String): Boolean {
        saveUri = null
        saveFile = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(MediaStore.MediaColumns.MIME_TYPE, mime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, "Download/GENZAI")
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return false
            val stream = contentResolver.openOutputStream(uri) ?: run {
                try { contentResolver.delete(uri, null, null) } catch (_: Exception) {}
                return false
            }
            saveUri = uri
            saveStream = stream
            return true
        }
        @Suppress("DEPRECATION")
        val publicDir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "GENZAI")
        val target = try {
            if (!publicDir.exists() && !publicDir.mkdirs()) null else File(publicDir, name)
        } catch (_: Exception) { null }
        if (target != null) {
            try {
                saveFile = target
                saveStream = FileOutputStream(target)
                return true
            } catch (_: Exception) {
                saveFile = null
            }
        }
        // 26–28 没有存储权限时写公共目录会失败；退回应用专属下载目录（不加新权限）。
        val ownDir = File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "GENZAI")
        return try {
            if (!ownDir.exists() && !ownDir.mkdirs()) return false
            val own = File(ownDir, name)
            saveFile = own
            saveStream = FileOutputStream(own)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun closeSaveTarget(keep: Boolean, pending: Boolean) {
        try { saveStream?.flush() } catch (_: Exception) {}
        try { saveStream?.close() } catch (_: Exception) {}
        saveStream = null
        val uri = saveUri
        if (uri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                if (keep) {
                    val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
                    contentResolver.update(uri, values, null, null)
                } else if (pending) {
                    contentResolver.delete(uri, null, null)
                }
            } catch (_: Exception) {}
        }
        val file = saveFile
        if (!keep && file != null) {
            try { file.delete() } catch (_: Exception) {}
        }
        saveUri = null
        saveFile = null
    }

    private fun resetSaveState() {
        saveName = ""
        saveMime = ""
        saveDeclaredBytes = 0L
        saveWrittenBytes = 0L
    }

    /**
     * 页面桥：saveBegin(name,mime,size) → saveChunk(base64) × N → saveEnd() / saveAbort()。
     * 来源必须是网关页面；文件名/mime/总大小都校验；base64 解码失败即失败；返回 JSON 字符串。
     */
    inner class SaveBridge {
        @JavascriptInterface
        fun saveBegin(name: String?, mime: String?, size: Int): String = try {
            if (!GatewayPolicy.isGateway(webView.url ?: "", prefs.baseUrl)) {
                saveJson(false, "SOURCE", "只允许从你配置的电脑保存")
            } else {
                val safeName = (name ?: "").trim()
                val safeMime = (mime ?: "").trim().lowercase()
                val declared = size.toLong()
                when {
                    !saveNameAllowed(safeName) -> saveJson(false, "NAME", "文件名不合法")
                    safeMime !in saveMimeAllow -> saveJson(false, "MIME", "这个类型不能保存")
                    declared <= 0L || declared > saveMaxBytes -> saveJson(false, "SIZE", "文件太大（最多 32MB）")
                    !openSaveTarget(safeName, safeMime) -> saveJson(false, "OPEN", "打不开下载目录")
                    else -> {
                        synchronized(saveLock) {
                            saveName = safeName
                            saveMime = safeMime
                            saveDeclaredBytes = declared
                            saveWrittenBytes = 0L
                        }
                        saveJson(true, "", "开始保存")
                    }
                }
            }
        } catch (_: Exception) {
            saveJson(false, "BEGIN", "保存失败")
        }

        @JavascriptInterface
        fun saveChunk(base64: String?): String = try {
            synchronized(saveLock) {
                val stream = saveStream
                if (stream == null) {
                    saveJson(false, "STATE", "没有开始保存")
                } else {
                    val bytes = try {
                        Base64.decode(base64 ?: "", Base64.DEFAULT)
                    } catch (_: Exception) {
                        closeSaveTarget(keep = false, pending = true)
                        resetSaveState()
                        return saveJson(false, "BASE64", "数据解不开")
                    }
                    if (bytes.isEmpty()) {
                        saveJson(false, "EMPTY", "收到空数据")
                    } else if (saveWrittenBytes + bytes.size > saveDeclaredBytes) {
                        closeSaveTarget(keep = false, pending = true)
                        resetSaveState()
                        saveJson(false, "SIZE", "文件比声明的大")
                    } else {
                        stream.write(bytes)
                        saveWrittenBytes += bytes.size
                        saveJson(true, "", "已写入 ${saveWrittenBytes}/${saveDeclaredBytes}")
                    }
                }
            }
        } catch (_: Exception) {
            try { closeSaveTarget(keep = false, pending = true) } catch (_: Exception) {}
            resetSaveState()
            saveJson(false, "WRITE", "写文件失败")
        }

        @JavascriptInterface
        fun saveEnd(): String = try {
            synchronized(saveLock) {
                if (saveStream == null) {
                    saveJson(false, "STATE", "没有开始保存")
                } else if (saveWrittenBytes != saveDeclaredBytes) {
                    closeSaveTarget(keep = false, pending = true)
                    resetSaveState()
                    saveJson(false, "SIZE", "文件不完整")
                } else {
                    closeSaveTarget(keep = true, pending = false)
                    resetSaveState()
                    saveJson(true, "", "已保存到下载/GENZAI")
                }
            }
        } catch (_: Exception) {
            saveJson(false, "END", "保存失败")
        }

        @JavascriptInterface
        fun saveAbort(): String = try {
            synchronized(saveLock) {
                closeSaveTarget(keep = false, pending = true)
                resetSaveState()
            }
            saveJson(true, "", "已取消")
        } catch (_: Exception) {
            saveJson(false, "ABORT", "取消失败")
        }

        /** P65-R18-fix8：网页「我的 → 关于 → 壳设置」打开原生设置页。 */
        @JavascriptInterface
        fun openSettings() {
            // JS 桥在 WebView 的后台线程回调，统一 post 回 UI 线程再起 Activity。
            try { webView.post { openSettingsFromPage() } } catch (_: Exception) {}
        }
    }

    // ── 首启 / 改地址 ──────────────────────────────────────────────────────

    private fun showSetup() {
        setupView.isVisible = true
        lockView.isVisible = false
        errorView.isVisible = false
        loadingView.isVisible = false
        webView.isVisible = false
        settingsButton.isVisible = false
        endpointInput.setText(prefs.lanUrl ?: "")
        endpointInput.setSelection(endpointInput.text.length)
        setupError.isVisible = false
    }

    private fun pasteFromClipboard() {
        val clipboard = getSystemService(ClipboardManager::class.java)
        val text = clipboard?.primaryClip
            ?.takeIf { it.itemCount > 0 }
            ?.getItemAt(0)
            ?.coerceToText(this)
            ?.toString()
        if (text.isNullOrBlank()) {
            toast("剪贴板里没有文字")
            return
        }
        endpointInput.setText(text.trim())
        setupError.isVisible = false
    }

    private fun saveEndpoint() {
        val endpoint = GatewayPolicy.parse(endpointInput.text.toString())
        if (endpoint == null) {
            setupError.text = "地址不对：填「主机:端口」，或直接粘贴电脑上的配对链接（http://…/m/#pair=…）"
            setupError.isVisible = true
            return
        }
        setupError.isVisible = false
        prefs.saveEndpoint(endpoint)
        loadedBase = endpoint.baseUrl
        webViewLoaded = false
        setupView.isVisible = false
        if (prefs.lockEnabled && !unlocked) {
            showLock()
        } else {
            enterShell()
            loadGateway()
        }
    }

    // ── 网页加载 ───────────────────────────────────────────────────────────

    /**
     * P65-R18-fix40：不再猜网络类型。永远**先试局域网**（配了的话），主页面打不开时在
     * onReceivedError 里自动切出门地址；两条都不通才显示错误页。这就是“局域网 → 出门”的顺序。
     */
    private fun loadGateway(force: Boolean = false) {
        val lan = prefs.lanUrl
        val remote = prefs.remoteUrl
        if (lan.isNullOrEmpty() && remote.isNullOrEmpty()) {
            showSetup()
            return
        }
        loadBase(lan ?: remote!!, force)
    }

    private fun loadBase(base: String, force: Boolean = false) {
        val useInitial = base == prefs.baseUrl
        val same = base == loadedBase && !force && !pageHadError
        prefs.baseUrl = base
        // P72-S8：当前网关地址变了（LAN↔出门）时让运行中的悬浮页切到同一源（共享该源的 IndexedDB 缓存）。
        try { PetOverlayService.instance?.onBaseUrlChanged() } catch (_: Exception) {}
        // 先显示 WebView/加载提示，避免探测/加载期间整屏纯黑；同地址重载时直接跳过。
        webView.isVisible = true
        if (same && webView.url?.startsWith("$base/") == true) {
            loadingView.isVisible = false
            return
        }
        loadingView.text = "正在连接 ${base.replace("http://", "").replace("https://", "")}…"
        loadingView.isVisible = true
        val url = (if (useInitial) prefs.initialUrl else null) ?: "$base/m/"
        loadedBase = base
        pageHadError = false
        errorView.isVisible = false
        webViewLoaded = true
        webView.loadUrl(url)
    }

    /** 换 Wi-Fi / 切流量时重新选一次；延迟 1.5 秒，避开网络刚切换的抖动。 */
    private fun registerNetworkAutoSwitch() {
        try {
            val cm = getSystemService(ConnectivityManager::class.java) ?: return
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    scheduleAutoSwitch()
                    // P72-S8-fix4：网络恢复时若悬浮服务/窗口不在且用户期望开着，自愈（系统不允许时静默忽略）。
                    try { handler.post { try { PetOverlayService.ensureAliveIfWanted(this@MainActivity) } catch (_: Exception) {} } } catch (_: Exception) {}
                }
            }
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        } catch (_: Exception) {}
    }

    private fun scheduleAutoSwitch() {
        if (!prefs.autoSwitch) return
        if (prefs.lanUrl.isNullOrEmpty() || prefs.remoteUrl.isNullOrEmpty()) return
        autoSwitchRunnable?.let { handler.removeCallbacks(it) }
        val runnable = Runnable {
            if (isFinishing || !unlocked) return@Runnable
            loadGateway()
        }
        autoSwitchRunnable = runnable
        handler.postDelayed(runnable, 1500)
    }

    private fun retryLoad() {
        pageHadError = false
        errorView.isVisible = false
        webView.isVisible = true
        loadGateway(force = true)
    }

    private fun showError(detail: String) {
        errorDetail.text = detail
        loadingView.isVisible = false
        errorView.isVisible = true
        webView.isVisible = false
    }

    private fun maybeCheckUpdate() {
        if (updateChecked) return
        val base = prefs.baseUrl ?: return
        updateChecked = true
        UpdateClient.check(base) { result ->
            if (isFinishing || isDestroyed) return@check
            val info = result.getOrNull() ?: return@check
            if (info.versionCode > BuildConfig.VERSION_CODE) {
                toast("发现新版本 ${info.version}：壳设置 → 检查更新")
            }
        }
    }

    // ── 锁 ─────────────────────────────────────────────────────────────────

    private fun showLock() {
        authenticating = false
        unlocked = false
        loadingView.isVisible = false
        lockView.isVisible = true
        webView.isVisible = false
        setupView.isVisible = false
        errorView.isVisible = false
        settingsButton.isVisible = false

        val canBiometric = AppLock.canUseBiometric(this)
        val hasCredential = AppLock.hasDeviceCredential(this)
        unlockButton.isVisible = canBiometric
        credentialButton.isVisible = hasCredential
        skipLockButton.isVisible = !canBiometric && !hasCredential
        disableLockButton.isVisible = !canBiometric && !hasCredential

        lockHint.text = when {
            canBiometric -> "用指纹/面容或锁屏密码确认是你本人"
            hasCredential -> "这台手机没有可用的生物识别，改用锁屏密码"
            else -> "这台手机没有设置指纹/面容，也没有锁屏密码。本次可以先进入，但建议去系统设置里加一个锁屏密码。"
        }
        if (canBiometric) {
            lockView.post { startUnlock() }
        }
    }

    private fun startUnlock() {
        if (!AppLock.canUseBiometric(this)) {
            launchDeviceCredential()
            return
        }
        authenticating = true
        lockHint.text = "正在等待系统验证…"
        AppLock.prompt(
            this,
            "解锁 GENZAI",
            "只用系统验证结果；壳不读取指纹或面容数据",
        ) { ok, message ->
            authenticating = false
            if (ok) {
                onUnlocked()
            } else {
                lockHint.text = message ?: "没有通过验证，点「解锁」再试"
            }
        }
    }

    private fun launchDeviceCredential() {
        val intent = AppLock.deviceCredentialIntent(this, "解锁 GENZAI")
        if (intent == null) {
            lockHint.text = "这台手机没有可用的系统锁；可以「仅本次进入」，或在系统设置里加锁屏密码。"
            skipLockButton.isVisible = true
            disableLockButton.isVisible = true
            return
        }
        credentialCallback = { ok ->
            if (ok) {
                onUnlocked()
            } else {
                lockHint.text = "没有通过验证，可以再试一次"
            }
        }
        try {
            credentialLauncher.launch(intent)
        } catch (error: Exception) {
            credentialCallback = null
            lockHint.text = "打不开系统锁：${error.message ?: "未知错误"}"
        }
    }

    private fun onUnlocked() {
        enterShell()
        if (!webViewLoaded) loadGateway() else webView.isVisible = true
    }

    private fun enterShell() {
        authenticating = false
        unlocked = true
        lockView.isVisible = false
        // P65-R18-fix8：壳设置搬进网页「我的 → 关于」，不再浮一个齿轮占网页顶栏。
        // 地址/重试仍走错误页的「修改地址」，所以这里藏掉不会让人进不去设置。
        settingsButton.isVisible = false
        lastStopAt = 0
    }

    // ── 退出 / 设置 ────────────────────────────────────────────────────────

    private fun confirmExit() {
        AlertDialog.Builder(this)
            .setTitle("要退出 GENZAI 吗？")
            .setMessage("退出后 ta 还在电脑上等你；下次打开会回到这里。")
            .setPositiveButton("退出") { _, _ -> finishAndRemoveTask() }
            .setNegativeButton("留下", null)
            .show()
    }

    private fun openSettings() {
        startActivity(Intent(this, SettingsActivity::class.java))
    }

    /** P65-R18-fix8：网页「我的 → 关于」里的「打开壳设置」走这里（UI 线程）。 */
    private fun openSettingsFromPage() {
        try { startActivity(Intent(this, SettingsActivity::class.java)) } catch (_: Exception) {}
    }

    private fun toast(text: String) {
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show()
    }

    companion object {
        private const val RELOCK_AFTER_MS = 2 * 60 * 1000L
    }
}
