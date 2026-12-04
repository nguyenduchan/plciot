package net.dieukhientudong.plc

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import org.json.JSONObject

/** Bấm "Đã nhận": báo server rồi ghi trạng thái vào tin đã lưu và thông báo. */
object Ack {
    fun send(c: Context, alert: JSONObject, done: () -> Unit = {}) {
        val app = c.applicationContext
        val id = alert.optString("id")
        Api.post(app, "ack", JSONObject().put("ref", alert.optString("ref"))) { status, _ ->
            val said = when (status) {
                200 -> "Đã ghi nhận."
                409 -> "Cảnh báo này đã đóng."
                else -> "Chưa gửi được, mở bảng điều khiển để bấm \"Đã nhận\"."
            }
            val state = if (status == 200) "acked" else if (status == 409) "closed" else null
            if (state != null) Store.mark(app, id, state)?.let { Notices.record(app, it, false) }
            Handler(Looper.getMainLooper()).post {
                Toast.makeText(app, said, Toast.LENGTH_LONG).show()
                done()
            }
        }
    }
}
