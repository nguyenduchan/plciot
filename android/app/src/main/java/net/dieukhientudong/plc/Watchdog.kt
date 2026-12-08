package net.dieukhientudong.plc

import android.app.AlarmManager
import android.app.Notification
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import org.json.JSONObject

/**
 * Mất mạng thì tin đẩy không tới được và không ai biết. Máy đã liên kết tự hỏi máy chủ mỗi 15 phút; không liên lạc được thì
 * kêu và hiện thông báo, nhắc lại mỗi 30 phút. Máy chủ cũng dựa vào lần hỏi này để biết máy còn nhận được cảnh báo.
 * Báo thức không chính xác (setAndAllowWhileIdle): khi máy ngủ sâu Android có thể trễ vài phút.
 */
class Watchdog : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext
        if (Store.key(app) == null) return
        schedule(app)
        if (intent.action != CHECK) {
            Store.contacted(app, System.currentTimeMillis())   // vừa bật máy / cập nhật app: tính lại từ đầu
            return
        }
        val pending = goAsync()
        check(app) { pending.finish() }
    }

    companion object {
        private const val CHECK = "net.dieukhientudong.plc.CHECK"
        private const val EVERY = 15 * 60_000L
        private const val QUIET = 14 * 60_000L
        private const val REPEAT = 30 * 60_000L - 60_000L
        private const val TAG = "link"
        private const val ID = 2

        private fun alarm(c: Context) = PendingIntent.getBroadcast(c, 1, Intent(c, Watchdog::class.java).setAction(CHECK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

        private fun schedule(c: Context) {
            c.getSystemService(AlarmManager::class.java)
                .setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + EVERY, alarm(c))
        }

        /** Gọi khi mở app hoặc vừa liên kết: đặt lịch và kiểm tra ngay. */
        fun start(c: Context) {
            val app = c.applicationContext
            if (Store.key(app) == null) return
            if (Store.contactedAt(app) == 0L) Store.contacted(app, System.currentTimeMillis())
            schedule(app)
            check(app) {}
        }

        fun stop(c: Context) {
            c.getSystemService(AlarmManager::class.java).cancel(alarm(c))
            Notices.manager(c).cancel(TAG, ID)
            Store.contacted(c, 0L)
        }

        private fun check(c: Context, done: () -> Unit) {
            val key = Store.key(c) ?: return done()
            Api.post(c, "refresh", JSONObject().put("key", key).put("beat", true)) { status, _ ->
                val now = System.currentTimeMillis()
                when {
                    status == 200 -> {
                        Store.contacted(c, now)
                        Notices.manager(c).cancel(TAG, ID)
                    }
                    status == 401 -> warn(c, now, "Máy này không còn liên kết", "Sẽ không đổ chuông cảnh báo. Mở app để liên kết lại.")
                    now - Store.contactedAt(c) >= QUIET -> warn(c, now, "Mất kết nối: không nhận được cảnh báo",
                        "Đã ${(now - Store.contactedAt(c)) / 60_000} phút không liên lạc được máy chủ. Kiểm tra Wi-Fi / 4G, hoặc kiểm tra trạm tại chỗ.")
                }
                done()
            }
        }

        private fun warn(c: Context, now: Long, title: String, text: String) {
            if (now - Store.warnedAt(c) < REPEAT) return
            Store.warned(c, now)
            Notices.createChannels(c)
            val tap = PendingIntent.getActivity(c, ID, Intent(c, HomeActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val n = Notification.Builder(c, Notices.LINK).setSmallIcon(R.drawable.ic_app).setContentTitle("⚠ $title").setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text)).setContentIntent(tap).setCategory(Notification.CATEGORY_ERROR)
                .setVisibility(Notification.VISIBILITY_PUBLIC).setAutoCancel(true).build()
            Notices.manager(c).notify(TAG, ID, n)
        }
    }
}
