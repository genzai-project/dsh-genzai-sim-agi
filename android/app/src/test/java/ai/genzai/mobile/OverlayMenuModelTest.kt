package ai.genzai.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** P72-S8-fix5：悬浮菜单纯逻辑模型单测（覆盖长按阈值/菜单动作语义/可见可操作；真机菜单视图仍需主人复测）。 */
class OverlayMenuModelTest {
    @Test
    fun longPressIsHalfSecond() {
        assertEquals(500L, OverlayMenuModel.LONG_PRESS_MS)
    }

    @Test
    fun onlyCloseStopsOverlayAndOnlyCollapseCollapses() {
        assertTrue(OverlayMenuModel.keepsOverlay(OverlayMenuModel.Action.BACK_TO_APP))
        assertTrue(OverlayMenuModel.keepsOverlay(OverlayMenuModel.Action.DONE))
        assertTrue(OverlayMenuModel.keepsOverlay(OverlayMenuModel.Action.COLLAPSE))
        assertFalse(OverlayMenuModel.keepsOverlay(OverlayMenuModel.Action.CLOSE))

        assertTrue(OverlayMenuModel.collapses(OverlayMenuModel.Action.COLLAPSE))
        assertFalse(OverlayMenuModel.collapses(OverlayMenuModel.Action.DONE))
        assertFalse(OverlayMenuModel.collapses(OverlayMenuModel.Action.CLOSE))

        assertTrue(OverlayMenuModel.opensApp(OverlayMenuModel.Action.BACK_TO_APP))
        assertFalse(OverlayMenuModel.opensApp(OverlayMenuModel.Action.CLOSE))
    }

    @Test
    fun buttonOrderAndActionsMatch() {
        assertEquals(listOf("完成", "收起", "关闭悬浮"), OverlayMenuModel.buttonLabels())
        assertEquals(OverlayMenuModel.Action.DONE, OverlayMenuModel.actionForButton(0))
        assertEquals(OverlayMenuModel.Action.COLLAPSE, OverlayMenuModel.actionForButton(1))
        assertEquals(OverlayMenuModel.Action.CLOSE, OverlayMenuModel.actionForButton(2))
        assertEquals(OverlayMenuModel.Action.DONE, OverlayMenuModel.actionForButton(99))
    }

    @Test
    fun choiceNormalizesSizeAndKeepsFlags() {
        assertEquals(OverlayMenuModel.Choice("s", true, false), OverlayMenuModel.normalizeChoice("s", true, false))
        assertEquals(OverlayMenuModel.Choice("l", false, true), OverlayMenuModel.normalizeChoice("l", false, true))
        assertEquals("m", OverlayMenuModel.normalizeChoice("huge", true, true).size)
        assertEquals("m", OverlayMenuModel.normalizeChoice(null, false, false).size)
        assertEquals(3, OverlayMenuModel.SIZE_LABELS.size)
        assertEquals("小", OverlayMenuModel.sizeLabel("s"))
        assertEquals("中", OverlayMenuModel.sizeLabel("m"))
        assertEquals("大", OverlayMenuModel.sizeLabel("l"))
        assertEquals("中", OverlayMenuModel.sizeLabel("bogus"))
    }
}
