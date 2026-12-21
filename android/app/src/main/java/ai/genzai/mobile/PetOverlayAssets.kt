package ai.genzai.mobile

import android.content.Context
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/**
 * P72-S8-fix：**安卓原生共享素材缓存**（系统悬浮层的权威字节来源）。
 *
 * 真机联调发现悬浮 WebView 与主页面不共享 IndexedDB，所以改由主页面经 `GenzaiPetBridge.petCache*`
 * 把已校验的公开素材原始字节分块写到 `filesDir/pet-overlay/assets/<id>.bin`（+ `<id>.json` 元数据），
 * 悬浮页经 `GenzaiOverlayHost.listAssets()/readAsset(id)` 读同一份原生字节（base64），不再依赖主页面 IDB。
 *
 * 安全/边界：
 *  - id 白名单 `[A-Za-z0-9][A-Za-z0-9._-]{0,79}` 且不含 `..` → 不能路径穿越/写目录外；
 *  - 只接受公开清单（PetOverlayStore 的 pet-assets.json）里声明的 legacy/motion 条目，end 时核对 id/mime/size/sha256 完全一致才落盘；
 *  - 单条 ≤ [MAX_ASSET_BYTES]（2MB，同 S7 单条预算），总容量 ≤ [MAX_TOTAL_BYTES]（96MB，同 S7 缓存预算），条数 ≤ [MAX_ENTRIES]；
 *  - 写临时文件 `.<id>.part` → 校验 → 原子 rename；失败/取消删临时文件；一次只允许一个上传会话；
 *  - 只存公开素材字节 + id/mime/size/sha256/时间，不存 token/会话/配对/正文/路径。
 */
object PetOverlayAssets {
    const val MAX_ASSET_BYTES = 2 * 1024 * 1024
    const val MAX_TOTAL_BYTES = 96L * 1024 * 1024
    const val MAX_ENTRIES = 240
    private val ID_RE = Regex("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$")
    val MIME_ALLOW: Set<String> = setOf("video/webm", "image/png", "image/gif", "image/webp", "image/jpeg", "application/json")

    private var uploadId: String? = null
    private var uploadMime: String = ""
    private var uploadSize: Long = 0L
    private var uploadWritten: Long = 0L
    private var uploadOut: FileOutputStream? = null
    private var uploadTmp: File? = null
    private var uploadDir: File? = null

    fun validId(id: String?): Boolean = id != null && ID_RE.matches(id) && !id.contains("..")

    private fun dir(context: Context): File {
        val d = File(File(context.filesDir, "pet-overlay"), "assets")
        if (!d.exists()) d.mkdirs()
        return d
    }

    private fun binFile(d: File, id: String) = File(d, "$id.bin")
    private fun metaFile(d: File, id: String) = File(d, "$id.json")
    private fun partFile(d: File, id: String) = File(d, ".$id.part")

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
            }
        }
        val bytes = digest.digest()
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) sb.append(String.format("%02x", b))
        return sb.toString()
    }

    private fun writeAtomic(target: File, bytes: ByteArray): Boolean {
        val tmp = File(target.parentFile, "." + target.name + ".tmp")
        return try {
            tmp.writeBytes(bytes)
            try { Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE) }
            catch (_: Exception) { Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING) }
            true
        } catch (_: Exception) {
            try { tmp.delete() } catch (_: Exception) {}
            false
        }
    }

    private fun error(code: String): JSONObject = JSONObject().put("ok", false).put("code", code)

    /** 在公开清单（legacy/motion 条目）里找 id；找不到返回 null（不允许写清单外的素材）。 */
    private fun manifestEntry(context: Context, id: String): JSONObject? {
        val manifest = try { JSONObject(PetOverlayStore.readManifest(context)) } catch (_: Exception) { return null }
        for (root in listOf("legacy", "motion")) {
            val entries = manifest.optJSONObject(root)?.optJSONArray("entries") ?: continue
            for (i in 0 until entries.length()) {
                val entry = entries.optJSONObject(i) ?: continue
                if (entry.optString("id", "") == id) return entry
            }
        }
        return null
    }

    /** 元数据清单：`{ok:true, assets:{id:{id,mime,size,sha256,at}}}`（只给悬浮页规划/统计用，无字节/路径/密钥）。 */
    @Synchronized
    fun list(context: Context): JSONObject {
        val assets = JSONObject()
        try {
            val d = dir(context)
            for (f in d.listFiles() ?: emptyArray()) {
                val name = f.name
                if (!name.endsWith(".json") || name.startsWith(".")) continue
                val id = name.dropLast(5)
                if (!validId(id)) continue
                try {
                    val obj = JSONObject(f.readText(Charsets.UTF_8))
                    if (obj.optString("id") != id) continue
                    val bin = binFile(d, id)
                    if (!bin.isFile) continue
                    val size = bin.length()
                    if (size <= 0L || size > MAX_ASSET_BYTES) continue
                    val meta = JSONObject().put("id", id).put("mime", obj.optString("mime", "")).put("size", size).put("sha256", obj.optString("sha256", ""))
                    if (obj.has("at")) meta.put("at", obj.optLong("at", 0L))
                    assets.put(id, meta)
                } catch (_: Exception) { /* 坏元数据跳过 */ }
            }
        } catch (_: Exception) {}
        return JSONObject().put("ok", true).put("assets", assets)
    }

    /** 读原生字节（base64）；id 不合法/文件不存在/超上限/读失败返回 ""。 */
    @Synchronized
    fun readBase64(context: Context, id: String?): String {
        if (!validId(id)) return ""
        return try {
            val bin = binFile(dir(context), id!!)
            if (!bin.isFile || bin.length() <= 0L || bin.length() > MAX_ASSET_BYTES) return ""
            Base64.encodeToString(bin.readBytes(), Base64.NO_WRAP)
        } catch (_: Exception) { "" }
    }

    @Synchronized
    fun delete(context: Context, id: String?): Boolean {
        if (!validId(id)) return false
        return try {
            val d = dir(context)
            binFile(d, id!!).delete()
            metaFile(d, id).delete()
            partFile(d, id).delete()
            true
        } catch (_: Exception) { false }
    }

    /** 清空原生共享缓存（角色页「清理桌宠素材缓存」时同步清；只删本目录内素材文件）。 */
    @Synchronized
    fun clear(context: Context): Boolean {
        return try {
            val d = dir(context)
            d.listFiles()?.forEach { f ->
                if (f.isFile && (f.name.endsWith(".bin") || f.name.endsWith(".json") || f.name.endsWith(".part") || f.name.endsWith(".tmp"))) f.delete()
            }
            true
        } catch (_: Exception) { false }
    }

    /** 新公开清单写入后：删掉清单里已不存在的旧素材（被替换的同 id 文件保留到新字节覆盖）。 */
    @Synchronized
    fun pruneNotInManifest(context: Context) {
        try {
            val manifest = try { JSONObject(PetOverlayStore.readManifest(context)) } catch (_: Exception) { return }
            val keep = HashSet<String>()
            for (root in listOf("legacy", "motion")) {
                val entries = manifest.optJSONObject(root)?.optJSONArray("entries") ?: continue
                for (i in 0 until entries.length()) {
                    val id = entries.optJSONObject(i)?.optString("id", "") ?: ""
                    if (validId(id)) keep.add(id)
                }
            }
            if (keep.isEmpty()) return
            val d = dir(context)
            d.listFiles()?.forEach { f ->
                val name = f.name
                val id = when {
                    name.endsWith(".bin") -> name.dropLast(4)
                    name.endsWith(".json") && !name.startsWith(".") -> name.dropLast(5)
                    else -> null
                }
                if (id != null && validId(id) && !keep.contains(id)) f.delete()
            }
        } catch (_: Exception) {}
    }

    /**
     * 开始一次分块上传：校验 id/mime/size 与公开清单声明一致、容量上限；打开 `.<id>.part`。
     * 若上一次上传没收尾，自动取消（不让坏状态卡住后续）。
     */
    @Synchronized
    fun begin(context: Context, id: String?, mime: String?, size: Int): JSONObject {
        cancelUploadLocked()
        if (!validId(id)) return error("PET_CACHE_ID")
        val m = (mime ?: "").trim().lowercase()
        if (m !in MIME_ALLOW) return error("PET_CACHE_MIME")
        val declared = size.toLong()
        if (declared <= 0L || declared > MAX_ASSET_BYTES) return error("PET_CACHE_SIZE")
        val entry = manifestEntry(context, id!!) ?: return error("PET_CACHE_NOT_IN_MANIFEST")
        if (entry.optString("mime", "").lowercase() != m) return error("PET_CACHE_MIME")
        if (entry.optLong("bytes", -1L) != declared) return error("PET_CACHE_SIZE")
        return try {
            val d = dir(context)
            var count = 0
            var total = 0L
            d.listFiles()?.forEach { f ->
                if (f.isFile && f.name.endsWith(".bin")) {
                    val fid = f.name.dropLast(4)
                    if (validId(fid) && fid != id) {
                        val sz = f.length()
                        if (sz > 0L) { count += 1; total += sz }
                    }
                }
            }
            if (count + 1 > MAX_ENTRIES || total + declared > MAX_TOTAL_BYTES) return error("PET_CACHE_FULL")
            val tmp = partFile(d, id)
            if (tmp.exists()) tmp.delete()
            val out = FileOutputStream(tmp, false)
            uploadId = id; uploadMime = m; uploadSize = declared; uploadWritten = 0L
            uploadOut = out; uploadTmp = tmp; uploadDir = d
            JSONObject().put("ok", true).put("id", id).put("size", declared)
        } catch (_: Exception) {
            cancelUploadLocked()
            error("PET_CACHE_OPEN")
        }
    }

    @Synchronized
    fun chunk(base64: String?): JSONObject {
        val out = uploadOut ?: return error("PET_CACHE_STATE")
        val id = uploadId ?: return error("PET_CACHE_STATE")
        val bytes = try { Base64.decode(base64 ?: "", Base64.DEFAULT) } catch (_: Exception) {
            cancelUploadLocked()
            return error("PET_CACHE_BASE64")
        }
        if (bytes.isEmpty()) return error("PET_CACHE_EMPTY")
        if (uploadWritten + bytes.size > uploadSize) {
            cancelUploadLocked()
            return error("PET_CACHE_SIZE")
        }
        return try {
            out.write(bytes)
            uploadWritten += bytes.size
            JSONObject().put("ok", true).put("id", id).put("written", uploadWritten)
        } catch (_: Exception) {
            cancelUploadLocked()
            error("PET_CACHE_WRITE")
        }
    }

    /**
     * 收尾：字节数必须等于 begin 声明；算 sha256 并与公开清单条目核对（id/mime/size/sha256 全一致才收）；
     * 通过后把临时文件原子 rename 成 `<id>.bin`，再原子写 `<id>.json` 元数据，返回 `{ok,id,size,sha256}`。
     */
    @Synchronized
    fun end(context: Context): JSONObject {
        val out = uploadOut ?: return error("PET_CACHE_STATE")
        val id = uploadId ?: return error("PET_CACHE_STATE")
        val tmp = uploadTmp
        val d = uploadDir
        val mime = uploadMime
        val declared = uploadSize
        val written = uploadWritten
        return try {
            out.flush()
            out.close()
            uploadOut = null
            if (written != declared) { cancelUploadLocked(); return error("PET_CACHE_SIZE") }
            if (tmp == null || d == null || !tmp.isFile || tmp.length() != declared) { cancelUploadLocked(); return error("PET_CACHE_SIZE") }
            val sha = sha256(tmp)
            val entry = manifestEntry(context, id)
            if (entry == null || entry.optString("mime", "").lowercase() != mime || entry.optLong("bytes", -1L) != declared
                || entry.optString("sha256", "").lowercase() != sha) {
                cancelUploadLocked()
                return error("PET_CACHE_NOT_PUBLIC")
            }
            val bin = binFile(d, id)
            try { Files.move(tmp.toPath(), bin.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE) }
            catch (_: Exception) { Files.move(tmp.toPath(), bin.toPath(), StandardCopyOption.REPLACE_EXISTING) }
            val meta = JSONObject().put("id", id).put("mime", mime).put("size", declared).put("sha256", sha).put("at", System.currentTimeMillis())
            if (!writeAtomic(metaFile(d, id), meta.toString().toByteArray(Charsets.UTF_8))) return error("PET_CACHE_META")
            uploadId = null; uploadMime = ""; uploadSize = 0L; uploadWritten = 0L; uploadTmp = null; uploadDir = null
            JSONObject().put("ok", true).put("id", id).put("size", declared).put("sha256", sha)
        } catch (_: Exception) {
            cancelUploadLocked()
            error("PET_CACHE_FINISH")
        }
    }

    @Synchronized
    fun abort(): JSONObject {
        cancelUploadLocked()
        return JSONObject().put("ok", true)
    }

    private fun cancelUploadLocked() {
        try { uploadOut?.close() } catch (_: Exception) {}
        uploadOut = null
        try { uploadTmp?.delete() } catch (_: Exception) {}
        uploadTmp = null; uploadDir = null; uploadId = null; uploadMime = ""; uploadSize = 0L; uploadWritten = 0L
    }
}
