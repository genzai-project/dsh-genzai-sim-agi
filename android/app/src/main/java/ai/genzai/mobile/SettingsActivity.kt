package ai.genzai.mobile

import android.os.Bundle
import android.view.View
import android.webkit.WebView
import android.webkit.WebViewDatabase
import android.widget.Button
import android.widget.EditText
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity

/**
 * 壳设置：地址、系统锁开关、清缓存、检查更新、版本与隐私说明。
 * 网页里的「我的」页（阶段四/六）只负责房间内设置；壳自己的设置在这里。
 */
class SettingsActivity : AppCompatActivity() {
    private lateinit var prefs: ShellPrefs
    private lateinit var addressValue: TextView
    private lateinit var lanValue: TextView
    private lateinit var remoteValue: TextView
    private lateinit var autoSwitch: Switch
    private lateinit var lockSwitch: Switch
    private lateinit var updateStatus: TextView
    private lateinit var versionText: TextView

    private var credentialCallback: ((Boolean) -> Unit)? = null
    private var adjustingLockSwitch = false

    private val credentialLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = credentialCallback
        credentialCallback = null
        callback?.invoke(result.resultCode == RESULT_OK)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = ShellPrefs(this)
        setContentView(R.layout.activity_settings)

        addressValue = findViewById(R.id.addressValue)
        lanValue = findViewById(R.id.lanValue)
        remoteValue = findViewById(R.id.remoteValue)
        autoSwitch = findViewById(R.id.autoSwitch)
        lockSwitch = findViewById(R.id.lockSwitch)
        updateStatus = findViewById(R.id.updateStatus)
        versionText = findViewById(R.id.versionText)

        addressValue.text = prefs.baseUrl ?: "还没有设置电脑地址"
        lanValue.text = prefs.lanUrl ?: "还没设置"
        remoteValue.text = prefs.remoteUrl ?: "未设置（出门不自动切换）"
        autoSwitch.isChecked = prefs.autoSwitch
        autoSwitch.setOnCheckedChangeListener { _, checked ->
            prefs.autoSwitch = checked
            toast(if (checked) "自动切换已开" else "自动切换已关")
        }
        versionText.text = "壳版本 ${BuildConfig.VERSION_NAME}（${BuildConfig.VERSION_CODE}）"
        updateStatus.text = ""

        findViewById<Button>(R.id.changeAddressButton).setOnClickListener { showAddressDialog() }
        findViewById<Button>(R.id.changeRemoteButton).setOnClickListener { showRemoteDialog() }
        findViewById<Button>(R.id.clearCacheButton).setOnClickListener { clearWebCache() }
        findViewById<Button>(R.id.checkUpdateButton).setOnClickListener { checkForUpdate() }

        lockSwitch.isChecked = prefs.lockEnabled
        lockSwitch.setOnCheckedChangeListener { _, checked ->
            if (adjustingLockSwitch) return@setOnCheckedChangeListener
            if (checked) {
                prefs.lockEnabled = true
                toast("锁已开启")
                return@setOnCheckedChangeListener
            }
            // 关锁前先让系统确认是本人；验证不过就保持开启。
            // 改回开关状态时会再触发一次监听，用 adjustingLockSwitch 防止递归/重复弹验证。
            adjustingLockSwitch = true
            lockSwitch.isChecked = true
            adjustingLockSwitch = false
            requestAuth("关闭壳的锁") { ok ->
                if (ok) {
                    prefs.lockEnabled = false
                    adjustingLockSwitch = true
                    lockSwitch.isChecked = false
                    adjustingLockSwitch = false
                    toast("锁已关闭")
                } else {
                    toast("没有通过验证，锁保持开启")
                }
            }
        }
    }

    private fun showAddressDialog() {
        val input = EditText(this).apply {
            setText(prefs.lanUrl ?: "")
            hint = "192.168.1.23:3199"
            setSingleLine(true)
            setPadding(48, 32, 48, 32)
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle("局域网地址（在家用）")
            .setView(input)
            .setPositiveButton("保存", null)
            .setNegativeButton("取消", null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val endpoint = GatewayPolicy.parse(input.text.toString())
                if (endpoint == null) {
                    input.error = "填「主机:端口」或粘贴配对链接"
                    return@setOnClickListener
                }
                prefs.saveEndpoint(endpoint)
                lanValue.text = endpoint.baseUrl
                addressValue.text = endpoint.baseUrl
                toast("局域网地址已更新；返回后自动重新加载")
                dialog.dismiss()
            }
        }
        dialog.show()
    }

    /** P65-R18-fix26：出门地址可选；留空/清除后只在局域网用。 */
    private fun showRemoteDialog() {
        val input = EditText(this).apply {
            setText(prefs.remoteUrl ?: "")
            hint = "https://… 或 公网IP:端口"
            setSingleLine(true)
            setPadding(48, 32, 48, 32)
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle("出门地址（可选）")
            .setView(input)
            .setPositiveButton("保存", null)
            .setNegativeButton("取消", null)
            .setNeutralButton("清除", null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val endpoint = GatewayPolicy.parse(input.text.toString())
                if (endpoint == null) {
                    input.error = "填「主机:端口」或粘贴配对链接"
                    return@setOnClickListener
                }
                prefs.saveRemote(endpoint)
                remoteValue.text = endpoint.baseUrl
                toast("出门地址已保存；换网时自动切换")
                dialog.dismiss()
            }
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
                prefs.remoteUrl = null
                remoteValue.text = "未设置（出门不自动切换）"
                toast("出门地址已清除")
                dialog.dismiss()
            }
        }
        dialog.show()
    }

    private fun clearWebCache() {
        try {
            WebView(this).clearCache(true)
            WebViewDatabase.getInstance(this).clearFormData()
            toast("网页缓存已清除（配对与登录状态保留）")
        } catch (error: Exception) {
            toast("清缓存失败：${error.message ?: "未知错误"}")
        }
    }

    private fun requestAuth(reason: String, onDone: (Boolean) -> Unit) {
        if (AppLock.canUseBiometric(this)) {
            AppLock.prompt(this, reason, "先确认是你本人") { ok, message ->
                if (isFinishing || isDestroyed) return@prompt
                if (!ok && !message.isNullOrBlank()) toast(message)
                onDone(ok)
            }
            return
        }
        if (AppLock.hasDeviceCredential(this)) {
            val intent = AppLock.deviceCredentialIntent(this, reason)
            if (intent != null) {
                credentialCallback = onDone
                try {
                    credentialLauncher.launch(intent)
                } catch (error: Exception) {
                    credentialCallback = null
                    toast("打不开系统锁：${error.message ?: "未知错误"}")
                    onDone(false)
                }
                return
            }
        }
        // 本机没有任何系统锁：关锁不会降低安全性，直接允许。
        onDone(true)
    }

    // ── 自更新 ─────────────────────────────────────────────────────────────

    private fun checkForUpdate() {
        val base = prefs.baseUrl
        if (base.isNullOrEmpty()) {
            updateStatus.text = "先设置电脑地址"
            return
        }
        updateStatus.text = "正在检查…"
        UpdateClient.check(base) { result ->
            if (isFinishing || isDestroyed) return@check
            result.fold(
                onSuccess = { info ->
                    if (info == null) {
                        updateStatus.text = "电脑上还没有可安装的版本"
                        return@fold
                    }
                    if (info.versionCode > BuildConfig.VERSION_CODE) {
                        updateStatus.text = "发现新版本 ${info.version}（${info.versionCode}）"
                        confirmInstall(base, info)
                    } else {
                        updateStatus.text = "已是最新：${BuildConfig.VERSION_NAME}（${BuildConfig.VERSION_CODE}）"
                    }
                },
                onFailure = { error ->
                    updateStatus.text = "检查失败：${error.message ?: "网络错误"}"
                },
            )
        }
    }

    private fun confirmInstall(base: String, info: UpdateClient.Info) {
        AlertDialog.Builder(this)
            .setTitle("安装 ${info.version}")
            .setMessage(info.notes.ifBlank { "新的壳版本" })
            .setPositiveButton("下载并安装") { _, _ -> downloadAndInstall(base, info) }
            .setNegativeButton("稍后", null)
            .show()
    }

    private fun downloadAndInstall(base: String, info: UpdateClient.Info) {
        updateStatus.text = "正在下载 0%"
        val progress = AlertDialog.Builder(this)
            .setTitle("正在下载安装包")
            .setMessage("请保持手机和电脑连接")
            .setCancelable(false)
            .create()
        progress.show()
        UpdateClient.download(
            this,
            base,
            info,
            { written, total ->
                val percent = if (total > 0) (written * 100 / total) else 0
                runOnUiThread {
                    if (!isFinishing && !isDestroyed) {
                        updateStatus.text = "正在下载 $percent%"
                        progress.setMessage("已下载 $percent%")
                    }
                }
            },
        ) { result ->
            if (isFinishing || isDestroyed) return@download
            progress.dismiss()
            result.fold(
                onSuccess = { file ->
                    updateStatus.text = "下载完成，正在打开系统安装器"
                    if (!UpdateClient.canInstall(this)) {
                        AlertDialog.Builder(this)
                            .setTitle("需要允许安装")
                            .setMessage("系统会问是否允许 GENZAI 安装应用；允许后再点一次「检查更新」。")
                            .setPositiveButton("去设置") { _, _ -> startActivity(UpdateClient.installPermissionIntent(this)) }
                            .setNegativeButton("稍后", null)
                            .show()
                        return@fold
                    }
                    try {
                        startActivity(UpdateClient.installIntent(this, file))
                    } catch (error: Exception) {
                        toast("打开安装器失败：${error.message ?: "未知错误"}")
                    }
                },
                onFailure = { error ->
                    updateStatus.text = "下载失败：${error.message ?: "网络错误"}"
                    toast("下载失败")
                },
            )
        }
    }

    private fun toast(text: String) {
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show()
    }
}
