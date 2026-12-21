package ai.genzai.mobile

/**
 * P72-S8-fix5：悬浮快捷菜单的**纯逻辑模型**（不依赖 Android 框架，JVM 单测直接覆盖）。
 *
 * 菜单不再是 Service 里的 AlertDialog（真机长按后会因 BadToken/主题问题把服务带崩），
 * 而是由 [PetOverlayService] 用 `WindowManager.addView(TYPE_APPLICATION_OVERLAY)` 自定义菜单视图承载；
 * 这里只定义：动作集合、动作语义（哪些动作保持悬浮服务/宠物窗口、哪个收起、哪个回 App、哪个真正关闭）与偏好归一化。
 */
object OverlayMenuModel {
    /** 约 0.5 秒长按打开菜单；固定值避免不同 ROM 的 longPressTimeout 差异。 */
    const val LONG_PRESS_MS = 500L

    /** 菜单里的动作：回 App / 完成 / 收起 / 关闭悬浮。 */
    enum class Action { BACK_TO_APP, DONE, COLLAPSE, CLOSE }

    /** 三个大小的展示文案（与角色页「桌宠」同口径）。 */
    val SIZE_LABELS: List<Pair<String, String>> = listOf("s" to "小", "m" to "中", "l" to "大")

    data class Choice(val size: String, val reduceMotion: Boolean, val autoActivity: Boolean)

    /** 归一化菜单选择：大小只认 s/m/l（未知回落 m）；开关只认布尔。 */
    fun normalizeChoice(size: String?, reduceMotion: Boolean, autoActivity: Boolean): Choice =
        Choice(OverlayGeometry.normalizeSize(size), reduceMotion, autoActivity)

    /** 某个动作之后，悬浮前台服务/宠物窗口是否应继续保留（只有 CLOSE 才真正关闭）。 */
    fun keepsOverlay(action: Action): Boolean = action != Action.CLOSE

    /** 只有「收起」切到收起态（保留服务与通知、释放渲染）。 */
    fun collapses(action: Action): Boolean = action == Action.COLLAPSE

    /** 只有「回 App」打开主界面（悬浮层继续保留在上层）。 */
    fun opensApp(action: Action): Boolean = action == Action.BACK_TO_APP

    /** 菜单按钮文案（顺序固定：完成 / 收起 / 关闭悬浮）。 */
    fun buttonLabels(): List<String> = listOf("完成", "收起", "关闭悬浮")

    fun actionForButton(index: Int): Action = when (index) {
        1 -> Action.COLLAPSE
        2 -> Action.CLOSE
        else -> Action.DONE
    }

    fun sizeLabel(size: String?): String = SIZE_LABELS.firstOrNull { it.first == OverlayGeometry.normalizeSize(size) }?.second ?: "中"
}
