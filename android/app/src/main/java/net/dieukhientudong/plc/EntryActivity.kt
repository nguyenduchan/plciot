package net.dieukhientudong.plc

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject

/** Biểu tượng app: đã sẵn sàng đổ chuông thì vào thẳng bảng điều khiển, còn thiếu gì thì mở màn cài đặt chuông. */
class EntryActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Readiness.ok(this)) startActivity(Web.intent(this)) else startActivity(Intent(this, HomeActivity::class.java))
        checkLink()
        Watchdog.start(this)
        finish()
    }

    /** Liên kết bị bỏ từ webapp: quên khoá để lần mở sau hiện lại màn cài đặt. */
    private fun checkLink() {
        val app = applicationContext
        val key = Store.key(app) ?: return
        // đã liên kết (đã đồng ý): để Firebase tự đổi mã đẩy khi cần
        if (FirebaseApp.getApps(app).isNotEmpty()) FirebaseMessaging.getInstance().isAutoInitEnabled = true
        Api.post(app, "refresh", JSONObject().put("key", key)) { status, reply ->
            if (status == 401 && reply.optString("error") == "not_linked" && Store.key(app) == key) Store.unlink(app)
        }
    }
}
