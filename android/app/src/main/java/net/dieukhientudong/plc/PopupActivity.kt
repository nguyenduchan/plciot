package net.dieukhientudong.plc

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.ScrollView
import org.json.JSONObject

/** Cửa sổ nổi hiện ngay sau màn chuông (kể cả khi máy khoá): đọc tin vừa báo, mở danh sách tin, bấm Đã nhận nếu chưa. */
class PopupActivity : Activity() {
    private var alert = JSONObject()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        @Suppress("DEPRECATION")
        if (Build.VERSION.SDK_INT < 27) window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED)
        read(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        read(intent)
    }

    private fun read(intent: Intent) {
        alert = Alert.parse(intent.getStringExtra("alert"))
        draw()
        if (intent.getBooleanExtra("ack", false)) {
            intent.removeExtra("ack")   // vẽ lại / xoay máy không gửi lần nữa
            send()
        }
    }

    private fun send() = Ack.send(this, alert) { if (!isDestroyed) draw() }

    private fun draw() {
        val now = Store.find(this, alert.optString("id")) ?: alert
        val box = Ui.column(this).apply { setPadding(48, 36, 48, 36) }
        box.addView(Ui.text(this, Alert.marked(now), 20f, bold = true))
        box.addView(Ui.text(this, Alert.details(now), 17f))
        val state = Alert.status(now)
        if (state.isNotEmpty()) box.addView(Ui.text(this, state, 15f, bold = true))
        if (now.optBoolean("canAck") && now.optString("ref").isNotEmpty() && now.optString("state").isEmpty()) {
            box.addView(Ui.button(this, "✅ Đã nhận") { send() })
        }
        box.addView(Ui.button(this, "📋 Mở tin cảnh báo") { list(now.optString("id")) })
        box.addView(Ui.button(this, "Đóng") { finish() })
        setContentView(ScrollView(this).apply { addView(box) })
        window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    }

    /** Danh sách tin không hiện trên màn khoá: xin mở khoá trước. */
    private fun list(id: String) {
        val open = {
            startActivity(Intent(this, MessagesActivity::class.java).putExtra("id", id).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            finish()
        }
        val guard = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        if (!guard.isKeyguardLocked) {
            open()
            return
        }
        guard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() = open()
        })
    }
}
