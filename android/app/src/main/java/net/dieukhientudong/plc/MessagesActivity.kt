package net.dieukhientudong.plc

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import org.json.JSONObject

/**
 * Mục tin cảnh báo của app: mới nhất ở trên, tin vừa chạm vào được tô nổi; còn mở thì bấm "Đã nhận" được.
 * Tắt chuông xong nhảy thẳng vào đây (extra "ring"): máy còn khoá thì vẫn hiện, nhưng chỉ tin vừa báo.
 */
class MessagesActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        arrive()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        arrive()
    }

    override fun onResume() {
        super.onResume()
        draw()
    }

    private fun arrive() {
        overLock(intent.getBooleanExtra("ring", false))
        if (intent.getBooleanExtra("ack", false)) {
            intent.removeExtra("ack")   // vẽ lại / xoay máy không gửi lần nữa
            ring()?.let { send(it) }
        }
    }

    private fun overLock(on: Boolean) {
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(on)
            return
        }
        @Suppress("DEPRECATION")
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED) else window.clearFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED)
    }

    /** Tin vừa đổ chuông: bản đã lưu, không có (thử chuông tại máy) thì bản màn chuông đưa sang. */
    private fun ring(): JSONObject? {
        val passed = intent.getStringExtra("alert") ?: return null
        return Store.find(this, intent.getStringExtra("id").orEmpty()) ?: Alert.parse(passed)
    }

    private fun send(a: JSONObject) = Ack.send(this, a) { if (!isDestroyed) draw() }

    private fun keyguard() = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager

    private fun draw() {
        val chosen = intent.getStringExtra("id").orEmpty()
        val box = Ui.column(this).apply { setPadding(32, 32, 32, 48) }
        box.addView(header())
        val rung = ring()
        if (rung != null && keyguard().isKeyguardLocked) {
            // trên màn khoá không bày lịch sử cảnh báo cho người cầm máy: cần mở khoá
            box.addView(entry(rung, true))
            box.addView(Ui.button(this, "🔓 Mở khoá để xem tất cả") { unlocked { draw() } })
        } else {
            val all = Store.messages(this)
            val list = (0 until all.length()).map { all.getJSONObject(it) }.toMutableList()
            if (rung != null && list.none { it.optString("id") == chosen }) list.add(0, rung)
            if (list.isEmpty()) box.addView(Ui.text(this, "Chưa có cảnh báo nào trên máy này.", 16f))
            for (a in list.sortedBy { if (it.optString("id") == chosen && chosen.isNotEmpty()) 0 else 1 }) box.addView(entry(a, a.optString("id") == chosen && chosen.isNotEmpty()))
        }
        setContentView(Ui.screen(this, ScrollView(this).apply { addView(box) }))
    }

    /** Đầu mục giống mục Thông báo của webapp: tên bên trái, nút đóng ở góc phải. */
    private fun header() = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL
        addView(Ui.text(context, "Tin cảnh báo", 24f, bold = true), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        addView(Ui.button(context, "✕") { close() }.apply {
            textSize = 22f
            contentDescription = "Đóng"
        }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
    }

    /** Đến từ màn chuông hoặc không có màn nào phía dưới thì đóng là về bảng điều khiển (máy còn khoá: về màn khoá); còn lại về màn trước. */
    private fun close() {
        if ((intent.getBooleanExtra("ring", false) || isTaskRoot) && !keyguard().isKeyguardLocked) startActivity(Web.intent(this))
        finish()
    }

    /** Làm việc cần máy đã mở khoá: đang khoá thì xin mở khoá trước. */
    private fun unlocked(then: () -> Unit) {
        if (!keyguard().isKeyguardLocked) {
            then()
            return
        }
        keyguard().requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() = then()
        })
    }

    private fun entry(a: JSONObject, chosen: Boolean) = Ui.column(this).let { inner ->
        val dark = Color.rgb(28, 28, 30)
        inner.addView(Ui.text(this, Alert.marked(a), 18f, dark, bold = true))
        inner.addView(Ui.text(this, Alert.details(a), 16f, dark))
        inner.addView(Ui.text(this, listOf(a.optLong("at").let { if (it > 0) "Tin tới máy ${Alert.stamp(it)}" else "" }, Alert.status(a)).filter { it.isNotEmpty() }.joinToString("\n"), 13f, Color.DKGRAY))
        if (a.optBoolean("canAck") && a.optString("ref").isNotEmpty() && a.optString("state").isEmpty()) {
            inner.addView(Ui.button(this, "✅ Đã nhận") { send(a) })
        }
        // mã sự kiện trên máy chủ; chuông thử tại máy không có
        a.optString("id").toLongOrNull()?.let { event ->
            inner.addView(Ui.button(this, "📍 Vào gateway có cảm biến báo lỗi") {
                unlocked {
                    startActivity(Web.point(this, event))
                    finish()
                }
            })
        }
        Ui.card(this, inner, if (chosen) Color.rgb(255, 236, 179) else Color.rgb(242, 242, 247))
    }
}
