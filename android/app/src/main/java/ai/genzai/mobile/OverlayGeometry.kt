package ai.genzai.mobile

/**
 * P72-S8：悬浮桌宠的纯几何逻辑（不依赖 Android 框架，JVM 单测直接覆盖）。
 *
 * 窗口形状固定 4:5（与手机素材锚点 768×960 同比例），紧贴宠物包围盒；
 * 位置用整屏像素坐标（gravity TOP|START），夹在安全区（整屏扣系统栏/挖孔）内。
 */
object OverlayGeometry {
    data class RectI(val left: Int, val top: Int, val right: Int, val bottom: Int) {
        val width: Int get() = right - left
        val height: Int get() = bottom - top
    }

    /** 只认 s/m/l；未知/空回落到 m。 */
    fun normalizeSize(value: String?): String = when (value) {
        "s" -> "s"
        "l" -> "l"
        else -> "m"
    }

    /** 宽度 dp：小 112 / 中 150 / 大 196；高度按 4:5。 */
    fun widthDp(size: String?): Int = when (normalizeSize(size)) {
        "s" -> 112
        "l" -> 196
        else -> 150
    }

    /** 4:5 高度，四舍五入到整 dp：112→140、150→188、196→245。 */
    fun heightDp(size: String?): Int = (widthDp(size) * 5 + 2) / 4

    /** 窗口像素尺寸（至少 1px）。 */
    fun windowPx(size: String?, density: Float): Pair<Int, Int> {
        val d = if (density.isFinite() && density > 0f) density else 1f
        val w = Math.round(widthDp(size) * d).coerceAtLeast(1)
        val h = Math.round(heightDp(size) * d).coerceAtLeast(1)
        return Pair(w, h)
    }

    fun clampX(x: Int, width: Int, safe: RectI): Int {
        val maxX = safe.right - width
        return if (maxX <= safe.left) safe.left else x.coerceIn(safe.left, maxX)
    }

    fun clampY(y: Int, height: Int, safe: RectI): Int {
        val maxY = safe.bottom - height
        return if (maxY <= safe.top) safe.top else y.coerceIn(safe.top, maxY)
    }

    /** 把窗口左上角夹进安全区；窗口比安全区还大时贴左上（不抛）。 */
    fun clamp(x: Int, y: Int, width: Int, height: Int, safe: RectI): Pair<Int, Int> =
        Pair(clampX(x, width, safe), clampY(y, height, safe))

    /** 首次出现：水平居中、靠下（离安全区底边约 12% 高度），不挡屏幕中间。 */
    fun defaultPosition(width: Int, height: Int, safe: RectI): Pair<Int, Int> {
        val x = safe.left + Math.max(0, (safe.width - width) / 2)
        val margin = Math.max(0, safe.height * 12 / 100)
        val y = clampY(safe.bottom - height - margin, height, safe)
        return Pair(clampX(x, width, safe), y)
    }

    /** 旋转/分辨率变化后是否仍在安全区（供诊断/单测；实际用 clamp 修正）。 */
    fun inside(x: Int, y: Int, width: Int, height: Int, safe: RectI): Boolean =
        x >= safe.left && y >= safe.top && x + width <= safe.right && y + height <= safe.bottom
}
