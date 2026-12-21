package ai.genzai.mobile

import android.net.Uri

/**
 * 壳的导航白名单：只允许配置的电脑（host + port）的 http 地址。
 * 页面导航、子资源、下载入口都过这里；file:// / https / 其他主机一律拦下。
 */
object GatewayPolicy {
    data class Endpoint(val baseUrl: String, val initialUrl: String, val host: String, val port: Int)

    private val URL_IN_TEXT = Regex("""https?://[^\s"'<>]+""", RegexOption.IGNORE_CASE)
    private val HOST_PORT_IN_TEXT = Regex("""\[[0-9A-Fa-f:.]+\]:\d{1,5}|[A-Za-z0-9.\-]+:\d{1,5}""")

    /** 接受 `主机:端口`、`http://主机:端口/m/`、配对链接 `http://…/m/#pair=…`。 */
    fun parse(raw: String?): Endpoint? {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return null
        val candidate = URL_IN_TEXT.find(text)?.value
            ?: HOST_PORT_IN_TEXT.find(text)?.value
            ?: text
        var normalized = candidate.trim()
        if (!normalized.contains("://")) normalized = "http://$normalized"
        val uri = try { Uri.parse(normalized) } catch (_: Exception) { return null }
        if (!uri.scheme.equals("http", ignoreCase = true)) return null
        val host = uri.host?.trim().orEmpty()
        if (host.isEmpty()) return null
        val port = portOf(uri)
        if (port !in 1..65535) return null
        val authority = if (host.contains(':')) "[$host]:$port" else "$host:$port"
        val base = "http://$authority"
        val fragment = uri.fragment
        val initial = if (!fragment.isNullOrEmpty() && fragment.startsWith("pair=")) {
            "$base/m/#$fragment"
        } else {
            "$base/m/"
        }
        return Endpoint(base, initial, host, port)
    }

    fun portOf(uri: Uri): Int {
        val explicit = uri.port
        if (explicit != -1) return explicit
        return if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
    }

    fun isGateway(url: String?, baseUrl: String?): Boolean {
        if (url.isNullOrEmpty() || baseUrl.isNullOrEmpty()) return false
        val target = try { Uri.parse(url) } catch (_: Exception) { return false }
        val base = try { Uri.parse(baseUrl) } catch (_: Exception) { return false }
        if (!target.scheme.equals("http", ignoreCase = true)) return false
        val targetHost = target.host?.trim().orEmpty()
        val baseHost = base.host?.trim().orEmpty()
        if (targetHost.isEmpty() || baseHost.isEmpty()) return false
        if (!targetHost.equals(baseHost, ignoreCase = true)) return false
        return portOf(target) == portOf(base)
    }
}
