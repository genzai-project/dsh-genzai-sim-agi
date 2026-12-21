package ai.genzai.mobile

import android.content.Context
import org.json.JSONObject
import java.io.File

/**
 * P72-S8：悬浮层要用的**公开、非秘密**数据落盘。
 *
 * 只存角色页已经拿到的公开素材清单（`pet.assets` 的 `legacy` 旧帧包 + `motion` 动作图公开视图：
 * 条目 id/mime/bytes/sha256、形态映射、图；没有 file/路径/密钥/会话/聊天正文）。
 * 位置：应用内部 `filesDir/pet-overlay/pet-assets.json`，上限 512KB；写临时文件再 rename。
 * 悬浮页通过 `GenzaiOverlayHost.getManifest()` 读它；拿不到就诚实占位。
 */
object PetOverlayStore {
    private const val DIR = "pet-overlay"
    private const val FILE = "pet-assets.json"
    const val MAX_MANIFEST_BYTES = 512 * 1024

    @Synchronized
    fun writeManifest(context: Context, raw: String?): Boolean {
        if (raw.isNullOrBlank()) return false
        val parsed = try { JSONObject(raw) } catch (_: Exception) { return false }
        val clean = JSONObject()
        try {
            // 只保留两个公开清单根；其余字段一律不落盘。
            if (parsed.has("legacy") && !parsed.isNull("legacy")) clean.put("legacy", parsed.get("legacy"))
            if (parsed.has("motion") && !parsed.isNull("motion")) clean.put("motion", parsed.get("motion"))
        } catch (_: Exception) { return false }
        if (!clean.has("legacy") && !clean.has("motion")) return false
        val bytes = try { clean.toString().toByteArray(Charsets.UTF_8) } catch (_: Exception) { return false }
        if (bytes.isEmpty() || bytes.size > MAX_MANIFEST_BYTES) return false
        return try {
            val dir = File(context.filesDir, DIR)
            if (!dir.exists() && !dir.mkdirs()) return false
            val tmp = File(dir, "$FILE.tmp")
            val dst = File(dir, FILE)
            tmp.writeBytes(bytes)
            if (dst.exists() && !dst.delete()) { tmp.delete(); return false }
            val ok = tmp.renameTo(dst)
            if (!ok) { try { tmp.delete() } catch (_: Exception) {} }
            ok
        } catch (_: Exception) {
            false
        }
    }

    @Synchronized
    fun readManifest(context: Context): String {
        return try {
            val file = File(File(context.filesDir, DIR), FILE)
            if (!file.isFile || file.length() <= 0L || file.length() > MAX_MANIFEST_BYTES) ""
            else file.readText(Charsets.UTF_8)
        } catch (_: Exception) { "" }
    }
}
