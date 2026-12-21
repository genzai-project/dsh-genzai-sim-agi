package ai.genzai.mobile

import android.content.Context

/**
 * 壳的本机设置。锁开关、局域网地址、出门地址都只存在这台手机（SharedPreferences），
 * 不写电脑、不写服务端 —— 换手机/重装壳 = 需要重新填地址与配对。
 *
 * P65-R18-fix26：双地址。新用户只填「局域网地址」，在家不需要 Tailscale/任何隧道；
 * 「出门地址」可选（frp/VPS/Tailscale 地址），启动时先探测局域网，通则用局域网，不通再切出门地址。
 */
class ShellPrefs(context: Context) {
    private val sp = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    /** 当前正在使用的地址（壳内部用；切换时更新）。 */
    var baseUrl: String?
        get() = sp.getString(KEY_BASE, null)?.takeIf { it.isNotBlank() }
        set(value) { sp.edit().putString(KEY_BASE, value).apply() }

    /** 局域网地址（在家用；新用户只需要这一项）。旧版本只有 base_url 时回退到它。 */
    var lanUrl: String?
        get() = sp.getString(KEY_LAN, null)?.takeIf { it.isNotBlank() } ?: baseUrl
        set(value) { sp.edit().putString(KEY_LAN, value).apply() }

    /** 出门地址（可选；frp/VPS/Tailscale 等公网可达地址）。 */
    var remoteUrl: String?
        get() = sp.getString(KEY_REMOTE, null)?.takeIf { it.isNotBlank() }
        set(value) { sp.edit().putString(KEY_REMOTE, value).apply() }

    /** 默认开：启动/换网时先试局域网，不通再试出门地址。 */
    var autoSwitch: Boolean
        get() = sp.getBoolean(KEY_AUTO, true)
        set(value) { sp.edit().putBoolean(KEY_AUTO, value).apply() }

    var initialUrl: String?
        get() = sp.getString(KEY_INITIAL, null)?.takeIf { it.isNotBlank() }
        set(value) { sp.edit().putString(KEY_INITIAL, value).apply() }

    /** 默认开：隐私锁是壳的默认行为；设置里可以关，系统没有任何锁时会明确提示。 */
    var lockEnabled: Boolean
        get() = sp.getBoolean(KEY_LOCK, true)
        set(value) { sp.edit().putBoolean(KEY_LOCK, value).apply() }

    /** 首启/改地址：填的是局域网地址；同时作为当前地址。 */
    fun saveEndpoint(endpoint: GatewayPolicy.Endpoint) {
        sp.edit()
            .putString(KEY_LAN, endpoint.baseUrl)
            .putString(KEY_BASE, endpoint.baseUrl)
            .putString(KEY_INITIAL, endpoint.initialUrl)
            .apply()
    }

    /** 只改出门地址（局域网地址不动）。 */
    fun saveRemote(endpoint: GatewayPolicy.Endpoint) {
        sp.edit().putString(KEY_REMOTE, endpoint.baseUrl).apply()
    }

    /** 首启带 #pair= 的链接只在第一次加载成功前保留；成功后回到普通 /m/。 */
    fun clearInitialUrl() {
        sp.edit().remove(KEY_INITIAL).apply()
    }

    fun clearEndpoint() {
        sp.edit().remove(KEY_BASE).remove(KEY_LAN).remove(KEY_REMOTE).remove(KEY_INITIAL).apply()
    }

    // ── P72-S8：系统悬浮桌宠的本机偏好（全部只在本机；不含密钥/会话）──────────

    /** 用户期望的悬浮开关（真正是否在跑看 PetOverlayService.isRunning()，不拿它冒充）。 */
    var overlayEnabled: Boolean
        get() = sp.getBoolean(KEY_OVERLAY_ENABLED, false)
        set(value) { sp.edit().putBoolean(KEY_OVERLAY_ENABLED, value).apply() }

    /** 收起 = 保留前台服务与通知，但释放并移除悬浮渲染。 */
    var overlayCollapsed: Boolean
        get() = sp.getBoolean(KEY_OVERLAY_COLLAPSED, false)
        set(value) { sp.edit().putBoolean(KEY_OVERLAY_COLLAPSED, value).apply() }

    /** 上次拖动到的整屏像素位置；<0 表示还没摆过（首次用默认位置）。 */
    var overlayX: Int
        get() = sp.getInt(KEY_OVERLAY_X, -1)
        set(value) { sp.edit().putInt(KEY_OVERLAY_X, value).apply() }

    var overlayY: Int
        get() = sp.getInt(KEY_OVERLAY_Y, -1)
        set(value) { sp.edit().putInt(KEY_OVERLAY_Y, value).apply() }

    /** 悬浮大小：s/m/l（与角色页「大小」同口径；未知回落 m）。 */
    var overlaySize: String
        get() = OverlayGeometry.normalizeSize(sp.getString(KEY_OVERLAY_SIZE, "m"))
        set(value) { sp.edit().putString(KEY_OVERLAY_SIZE, OverlayGeometry.normalizeSize(value)).apply() }

    var overlayReduceMotion: Boolean
        get() = sp.getBoolean(KEY_OVERLAY_REDUCE, false)
        set(value) { sp.edit().putBoolean(KEY_OVERLAY_REDUCE, value).apply() }

    /** 手机本地自动活动（默认开）；关掉后只在被摸/状态变化时动。 */
    var overlayAutoActivity: Boolean
        get() = sp.getBoolean(KEY_OVERLAY_AUTO, true)
        set(value) { sp.edit().putBoolean(KEY_OVERLAY_AUTO, value).apply() }

    companion object {
        private const val PREFS_NAME = "genzai_shell"
        private const val KEY_BASE = "base_url"
        private const val KEY_LAN = "lan_url"
        private const val KEY_REMOTE = "remote_url"
        private const val KEY_AUTO = "auto_switch"
        private const val KEY_INITIAL = "initial_url"
        private const val KEY_LOCK = "lock_enabled"
        private const val KEY_OVERLAY_ENABLED = "overlay_enabled"
        private const val KEY_OVERLAY_COLLAPSED = "overlay_collapsed"
        private const val KEY_OVERLAY_X = "overlay_x"
        private const val KEY_OVERLAY_Y = "overlay_y"
        private const val KEY_OVERLAY_SIZE = "overlay_size"
        private const val KEY_OVERLAY_REDUCE = "overlay_reduce_motion"
        private const val KEY_OVERLAY_AUTO = "overlay_auto_activity"
    }
}
