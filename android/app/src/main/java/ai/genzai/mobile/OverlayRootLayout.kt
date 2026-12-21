package ai.genzai.mobile

import android.content.Context
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.widget.FrameLayout
import kotlin.math.hypot
import kotlin.math.roundToInt

/**
 * P72-S8：悬浮窗根容器（透明 FrameLayout）。
 *
 * 触摸策略（fix4：去掉常驻「⋯」按钮，全部手势都在宠物窗口本身完成）：
 *  - 根容器在 onInterceptTouchEvent **一律接管**（WebView 不直接处理触摸，避免误选/误触网页；子 View 也拿不到触摸）；
 *  - 按下 → 记 raw 坐标与窗口起点并安排 500ms 长按计时；
 *  - 移动超过 touchSlop → 进入拖动（取消长按；持续回调 onDragTo 绝对坐标，由服务夹取安全区并 updateViewLayout）；
 *  - 抬起且没拖动、没触发长按 → onTap（页面本地摸摸反应）；
 *  - 长按（未拖动，约 0.5 秒）→ onLongPress（快捷菜单）；长按后抬起不再算轻点；
 *  - ACTION_CANCEL（系统抢走触摸/窗口失焦）→ 取消长按计时；若在拖动则结束拖动并保存位置，不算轻点；
 *  - 只处理单指（pointer 0）；多指的第二指按下不改变拖动/长按状态。
 */
class OverlayRootLayout(context: Context, private val listener: Listener) : FrameLayout(context) {
    interface Listener {
        fun onDragStart()
        fun onDragTo(x: Int, y: Int)
        fun onDragEnd()
        fun onTap()
        fun onLongPress()
    }

    private val slop = ViewConfiguration.get(context).scaledTouchSlop.toFloat().coerceAtLeast(4f)
    // 约 0.5 秒长按（固定 500ms，避免不同 ROM 的 longPressTimeout 差异导致过快/过慢）。
    private val longPressMs = 500L

    private var downX = 0f
    private var downY = 0f
    private var originX = 0
    private var originY = 0
    private var startWinX = 0
    private var startWinY = 0
    private var dragging = false
    private var longFired = false

    private val longPress = Runnable {
        if (!dragging && !longFired) {
            longFired = true
            listener.onLongPress()
        }
    }

    /** 由服务在每次移动/改尺寸后同步当前窗口左上角（px）。 */
    fun setOrigin(x: Int, y: Int) {
        originX = x
        originY = y
    }

    override fun onInterceptTouchEvent(ev: MotionEvent): Boolean = true

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.rawX
                downY = event.rawY
                // 拖动用「按下时的窗口位置 + 本次手势累计位移」；服务拖动中会持续更新 origin，不能拿它当起点。
                startWinX = originX
                startWinY = originY
                dragging = false
                longFired = false
                removeCallbacks(longPress)
                postDelayed(longPress, longPressMs)
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = event.rawX - downX
                val dy = event.rawY - downY
                if (!dragging && !longFired && hypot(dx.toDouble(), dy.toDouble()) > slop) {
                    dragging = true
                    removeCallbacks(longPress)
                    listener.onDragStart()
                }
                if (dragging) listener.onDragTo(startWinX + dx.roundToInt(), startWinY + dy.roundToInt())
            }
            MotionEvent.ACTION_UP -> {
                removeCallbacks(longPress)
                if (dragging) {
                    dragging = false
                    listener.onDragEnd()
                } else if (!longFired) {
                    performClick()
                    listener.onTap()
                }
            }
            MotionEvent.ACTION_CANCEL -> {
                removeCallbacks(longPress)
                if (dragging) {
                    dragging = false
                    listener.onDragEnd()
                }
            }
        }
        return true
    }

    override fun performClick(): Boolean {
        super.performClick()
        return true
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(longPress)
        super.onDetachedFromWindow()
    }
}
