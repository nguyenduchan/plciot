package net.dieukhientudong.plc

import android.content.Intent
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

/** Tin đẩy chỉ-dữ-liệu từ server: cảnh báo khẩn → chuông báo thức; còn lại → thông báo thường. */
class PushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        val key = Store.key(this) ?: return
        Api.post(this, "refresh", JSONObject().put("key", key).put("push", token))
    }

    override fun onMessageReceived(message: RemoteMessage) {
        if (Store.key(this) == null) return
        val data = message.data
        if (data["type"] != "alert") return
        val alert = Store.save(this, Alert.fromPush(data, System.currentTimeMillis()))
        val ref = alert.optString("ref")
        if (alert.optBoolean("urgent")) {
            Notices.record(this, alert, false)
            try {
                startForegroundService(Intent(this, AlarmService::class.java).putExtra("alert", alert.toString()))
            } catch (_: Exception) {
                Notices.record(this, alert, true)   // máy không cho mở dịch vụ: vẫn hiện tin
                return
            }
        } else {
            Notices.record(this, alert, true)
        }
        if (ref.isNotEmpty()) Api.post(this, "received", JSONObject().put("ref", ref))
    }
}
