package ai.genzai.mobile

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * 壳内自更新：从**同一台电脑**的网关取版本信息与 APK，校验 SHA-256 后交给系统安装器。
 * 不信任任何第三方下载源；签名校验由 Android 安装器兜底（同签名才能覆盖安装）。
 */
object UpdateClient {
    data class Info(
        val version: String,
        val versionCode: Int,
        val size: Long,
        val sha256: String,
        val notes: String,
        val at: String,
    )

    private val executor = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private const val MAX_APK_BYTES = 200L * 1024L * 1024L
    private val SHA256_HEX = Regex("^[0-9a-fA-F]{64}$")
    private val VERSION_NAME = Regex("^\\d+\\.\\d+\\.\\d+$")

    fun check(baseUrl: String, onDone: (Result<Info?>) -> Unit) {
        executor.execute {
            val result = try {
                Result.success(fetchInfo(baseUrl))
            } catch (error: Exception) {
                Result.failure(error)
            }
            main.post { onDone(result) }
        }
    }

    private fun fetchInfo(baseUrl: String): Info? {
        val url = URL("${baseUrl.trimEnd('/')}/m/api/app/version")
        val connection = (url.openConnection() as HttpURLConnection).apply {
            connectTimeout = 8000
            readTimeout = 15000
            requestMethod = "GET"
            useCaches = false
            setRequestProperty("Accept", "application/json")
        }
        try {
            val code = connection.responseCode
            if (code == 404) return null
            if (code != 200) throw IOException("取版本信息失败（HTTP $code）")
            val text = connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            if (text.length > 64 * 1024) throw IOException("版本信息太大")
            val json = JSONObject(text)
            val version = json.optString("version")
            val versionCode = json.optInt("versionCode", 0)
            val size = json.optLong("size", 0)
            val sha256 = json.optString("sha256")
            val notes = json.optString("notes")
            val at = json.optString("at")
            if (!VERSION_NAME.matches(version)) throw IOException("版本号格式不对")
            if (versionCode <= 0 || size <= 0 || size > MAX_APK_BYTES) throw IOException("安装包信息不对")
            if (!SHA256_HEX.matches(sha256)) throw IOException("SHA-256 格式不对")
            return Info(version, versionCode, size, sha256.lowercase(), notes.take(500), at.take(40))
        } finally {
            connection.disconnect()
        }
    }

    fun download(
        context: Context,
        baseUrl: String,
        info: Info,
        onProgress: (written: Long, total: Long) -> Unit,
        onDone: (Result<File>) -> Unit,
    ) {
        executor.execute {
            val result = try {
                Result.success(downloadApk(context, baseUrl, info, onProgress))
            } catch (error: Exception) {
                Result.failure(error)
            }
            main.post { onDone(result) }
        }
    }

    private fun downloadApk(
        context: Context,
        baseUrl: String,
        info: Info,
        onProgress: (Long, Long) -> Unit,
    ): File {
        val dir = File(context.cacheDir, "updates")
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("无法创建缓存目录")
        val target = File(dir, "genzai-${info.version}.apk")
        val partial = File(dir, "genzai-${info.version}.apk.part")
        if (partial.exists()) partial.delete()
        val url = URL("${baseUrl.trimEnd('/')}/m/api/app/download")
        val connection = (url.openConnection() as HttpURLConnection).apply {
            connectTimeout = 10000
            readTimeout = 30000
            requestMethod = "GET"
            useCaches = false
            instanceFollowRedirects = false
            setRequestProperty("Accept", "application/vnd.android.package-archive")
        }
        try {
            val code = connection.responseCode
            if (code != 200) throw IOException("下载失败（HTTP $code）")
            val declared = connection.contentLengthLong
            if (declared > MAX_APK_BYTES) throw IOException("安装包太大")
            val total = if (declared > 0) declared else info.size
            val digest = MessageDigest.getInstance("SHA-256")
            var written = 0L
            connection.inputStream.use { input ->
                partial.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        written += read
                        if (written > MAX_APK_BYTES) throw IOException("安装包太大")
                        digest.update(buffer, 0, read)
                        output.write(buffer, 0, read)
                        onProgress(written, total)
                    }
                }
            }
            if (written != info.size) throw IOException("下载大小不对（$written ≠ ${info.size}）")
            val actual = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actual.equals(info.sha256, ignoreCase = true)) {
                throw IOException("SHA-256 校验失败，安装包可能不完整")
            }
            if (target.exists()) target.delete()
            if (!partial.renameTo(target)) {
                partial.copyTo(target, true)
                partial.delete()
            }
            return target
        } finally {
            connection.disconnect()
            if (partial.exists()) partial.delete()
        }
    }

    fun canInstall(context: Context): Boolean = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.packageManager.canRequestPackageInstalls()
        } else {
            true
        }
    } catch (_: Exception) {
        true
    }

    fun installPermissionIntent(context: Context): Intent =
        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    fun installIntent(context: Context, apk: File): Intent {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
        return Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    }
}
