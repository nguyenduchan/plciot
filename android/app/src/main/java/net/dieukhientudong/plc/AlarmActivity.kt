package net.dieukhientudong.plc

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import org.json.JSONObject

/** Màn hình "cuộc gọi" cảnh báo, hiện cả khi máy khoá: nơi lắp, sự cố, chi tiết cỡ chữ lớn; nút luôn ở đáy. */
class AlarmActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        @Suppress("DEPRECATION")
        if (Build.VERSION.SDK_INT < 27) window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        draw(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        draw(intent)
    }

    private fun draw(intent: Intent) {
        val alert = Alert.parse(intent.getStringExtra("alert"))
        val info = Ui.column(this).apply { gravity = Gravity.CENTER_HORIZONTAL }
        info.addView(Ui.text(this, alert.optString("title"), 20f, Color.WHITE, center = true))
        val station = alert.optString("station")
        if (station.isNotEmpty()) info.addView(Ui.text(this, station, 32f, Color.WHITE, bold = true, center = true))
        val fault = alert.optString("fault")
        if (fault.isNotEmpty()) info.addView(Ui.text(this, fault, 22f, Color.WHITE, center = true))
        val detail = alert.optString("detail")
        val card = if (detail.isNotEmpty()) detail else if (station.isEmpty()) alert.optString("body") else ""
        if (card.isNotEmpty()) info.addView(Ui.card(this, Ui.text(this, card, 24f, Color.BLACK, bold = true, center = true), Color.WHITE))
        val small = listOf(alert.optString("time").let { if (it.isEmpty()) "" else "Xảy ra lúc $it" }, alert.optString("gateway").let { if (it.isEmpty()) "" else "Gateway: $it" },
            Alert.status(alert)).filter { it.isNotEmpty() }.joinToString("\n")
        if (small.isNotEmpty()) info.addView(Ui.text(this, small, 17f, Color.WHITE, center = true))

        val page = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 48, 48, 32)
        }
        page.addView(ScrollView(this).apply { addView(info) }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        if (alert.optBoolean("canAck") && alert.optString("ref").isNotEmpty()) page.addView(big("✅ ĐÃ NHẬN") { quiet(alert, true) })
        page.addView(big("Tắt chuông") { quiet(alert, false) })
        setContentView(Ui.screen(this, page, Color.rgb(150, 0, 0)))
    }

    private fun big(label: String, onTap: () -> Unit): View = Ui.button(this, label, onTap).apply {
        textSize = 20f
        minHeight = 180
    }

    /** Tắt chuông rồi nhảy thẳng vào mục tin cảnh báo, tin vừa báo nằm trên cùng. */
    private fun quiet(alert: JSONObject, ack: Boolean) {
        stopService(Intent(this, AlarmService::class.java))
        startActivity(Intent(this, MessagesActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra("ring", true).putExtra("id", alert.optString("id")).putExtra("alert", alert.toString()).putExtra("ack", ack))
        finish()
    }
}
