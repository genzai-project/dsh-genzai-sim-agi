package ai.genzai.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** P72-S8：悬浮窗纯几何单测（不依赖 Android 框架/设备；真机 UI 仍需主人验收）。 */
class OverlayGeometryTest {
    private val portrait = OverlayGeometry.RectI(0, 80, 1080, 2300)
    private val landscape = OverlayGeometry.RectI(40, 0, 2360, 1040)

    @Test
    fun sizeNormalizesUnknownToMedium() {
        assertEquals("s", OverlayGeometry.normalizeSize("s"))
        assertEquals("m", OverlayGeometry.normalizeSize("m"))
        assertEquals("l", OverlayGeometry.normalizeSize("l"))
        assertEquals("m", OverlayGeometry.normalizeSize(null))
        assertEquals("m", OverlayGeometry.normalizeSize(""))
        assertEquals("m", OverlayGeometry.normalizeSize("xl"))
        assertEquals("m", OverlayGeometry.normalizeSize("L"))
    }

    @Test
    fun windowSizesFollowFourByFiveAspect() {
        assertEquals(112, OverlayGeometry.widthDp("s"))
        assertEquals(140, OverlayGeometry.heightDp("s"))
        assertEquals(150, OverlayGeometry.widthDp("m"))
        assertEquals(188, OverlayGeometry.heightDp("m"))
        assertEquals(196, OverlayGeometry.widthDp("l"))
        assertEquals(245, OverlayGeometry.heightDp("l"))
        // density 3：中号 = 450×564 px
        assertEquals(Pair(450, 564), OverlayGeometry.windowPx("m", 3f))
        // 坏 density 回落 1，未知大小回落 m，且至少 1px
        assertEquals(Pair(150, 188), OverlayGeometry.windowPx("bogus", 0f))
        val (w, h) = OverlayGeometry.windowPx("s", -2f)
        assertTrue(w >= 1 && h >= 1)
    }

    @Test
    fun clampKeepsWindowInsideSafeRect() {
        val (x, y) = OverlayGeometry.clamp(-500, -500, 450, 564, portrait)
        assertEquals(Pair(0, 80), Pair(x, y))
        val (rx, ry) = OverlayGeometry.clamp(5000, 5000, 450, 564, portrait)
        assertEquals(Pair(1080 - 450, 2300 - 564), Pair(rx, ry))
        assertTrue(OverlayGeometry.inside(rx, ry, 450, 564, portrait))
        val (midX, midY) = OverlayGeometry.clamp(120, 300, 450, 564, portrait)
        assertEquals(Pair(120, 300), Pair(midX, midY))
    }

    @Test
    fun rotationFromPortraitCornerReclampsIntoLandscape() {
        // 竖屏拖到右下角：x=630, y=1736 → 横屏后 x 超过 2360-450=1910、y 超过 1040-564=476。
        val before = OverlayGeometry.clamp(5000, 5000, 450, 564, portrait)
        assertEquals(Pair(630, 1736), before)
        val after = OverlayGeometry.clamp(before.first, before.second, 450, 564, landscape)
        // x=630 在横屏仍合法（< 1910）保留；y=1736 超出 476 → 夹回底边内。
        assertEquals(Pair(630, 1040 - 564), after)
        assertTrue(OverlayGeometry.inside(after.first, after.second, 450, 564, landscape))
        // 横屏最右下的位置再转回竖屏：x 超界夹回 630，y=476 保留。
        val back = OverlayGeometry.clamp(1910, 476, 450, 564, portrait)
        assertEquals(Pair(630, 476), back)
        assertTrue(OverlayGeometry.inside(back.first, back.second, 450, 564, portrait))
    }

    @Test
    fun windowLargerThanSafeAreaPinsToTopLeftWithoutCrash() {
        val tiny = OverlayGeometry.RectI(10, 20, 110, 220)
        val (x, y) = OverlayGeometry.clamp(50, 60, 450, 564, tiny)
        assertEquals(Pair(10, 20), Pair(x, y))
        val (dx, dy) = OverlayGeometry.defaultPosition(450, 564, tiny)
        assertEquals(Pair(10, 20), Pair(dx, dy))
    }

    @Test
    fun defaultPositionIsCenteredNearBottomAndInside() {
        val (x, y) = OverlayGeometry.defaultPosition(450, 564, portrait)
        // 水平居中：(1080-450)/2 = 315
        assertEquals(315, x)
        // 底部留 12% 安全区高度：2300-564-266 = 1470
        assertEquals(1470, y)
        assertTrue(OverlayGeometry.inside(x, y, 450, 564, portrait))
        // 底边贴边/超出时仍夹在安全区
        val safe = OverlayGeometry.RectI(0, 0, 1080, 600)
        val (sx, sy) = OverlayGeometry.defaultPosition(450, 564, safe)
        assertTrue(OverlayGeometry.inside(sx, sy, 450, 564, safe))
        assertTrue(OverlayGeometry.inside(x, y, 450, 564, portrait))
    }

    @Test
    fun insideRejectsOutOfBoundsOnEachEdge() {
        assertTrue(OverlayGeometry.inside(0, 80, 450, 564, portrait))
        assertFalse(OverlayGeometry.inside(-1, 80, 450, 564, portrait))
        assertFalse(OverlayGeometry.inside(0, 79, 450, 564, portrait))
        assertFalse(OverlayGeometry.inside(631, 80, 450, 564, portrait))
        assertFalse(OverlayGeometry.inside(0, 1737, 450, 564, portrait))
    }
}
