package net.dieukhientudong.plc

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.widget.ScrollView
import org.json.JSONObject

/** Đọc lại cảnh báo sau khi tắt chuông: mới nhất ở trên, tin vừa chạm vào được tô nổi; còn mở thì bấm "Đã nhận" được. */
class MessagesActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        draw()
    }

    private fun draw() {
        val chosen = intent.getStringExtra("id").orEmpty()
        val box = Ui.column(this).apply { setPadding(32, 32, 32, 48) }
        box.addView(Ui.text(this, "Tin cảnh báo", 24f, bold = true))
        box.addView(Ui.button(this, "Mở bảng điều khiển") { startActivity(Web.intent(this)) })
        val all = Store.messages(this)
        if (all.length() == 0) box.addView(Ui.text(this, "Chưa có cảnh báo nào trên máy này.", 16f))
        val list = (0 until all.length()).map { all.getJSONObject(it) }
        for (a in list.sortedBy { if (it.optString("id") == chosen && chosen.isNotEmpty()) 0 else 1 }) box.addView(entry(a, a.optString("id") == chosen && chosen.isNotEmpty()))
        setContentView(Ui.screen(this, ScrollView(this).apply { addView(box) }))
    }

    private fun entry(a: JSONObject, chosen: Boolean) = Ui.column(this).let { inner ->
        val dark = Color.rgb(28, 28, 30)
        inner.addView(Ui.text(this, Alert.marked(a), 18f, dark, bold = true))
        inner.addView(Ui.text(this, Alert.details(a), 16f, dark))
        inner.addView(Ui.text(this, listOf("Tin tới máy ${Alert.stamp(a.optLong("at"))}", Alert.status(a)).filter { it.isNotEmpty() }.joinToString("\n"), 13f, Color.DKGRAY))
        if (a.optBoolean("canAck") && a.optString("ref").isNotEmpty() && a.optString("state").isEmpty()) {
            inner.addView(Ui.button(this, "✅ Đã nhận") { Ack.send(this, a) { if (!isDestroyed) draw() } })
        }
        Ui.card(this, inner, if (chosen) Color.rgb(255, 236, 179) else Color.rgb(242, 242, 247))
    }
}
