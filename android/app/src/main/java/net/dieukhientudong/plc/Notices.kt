package net.dieukhientudong.plc

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import org.json.JSONObject

object Notices {
    const val ALARM = "alarm"
    const val INFO = "info"
    private const val RECORD = "record"

    fun manager(c: Context): NotificationManager = c.getSystemService(NotificationManager::class.java)

    fun createChannels(c: Context) {
        // kênh chuông không có tiếng riêng: AlarmService tự phát qua âm lượng Báo thức
        val alarm = NotificationChannel(ALARM, "Chuông cảnh báo khẩn", NotificationManager.IMPORTANCE_HIGH)
        alarm.setSound(null, null)
        alarm.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        manager(c).createNotificationChannel(alarm)
        manager(c).createNotificationChannel(NotificationChannel(INFO, "Tin cảnh báo", NotificationManager.IMPORTANCE_HIGH))
        manager(c).createNotificationChannel(NotificationChannel(RECORD, "Nội dung cảnh báo đã đổ chuông", NotificationManager.IMPORTANCE_LOW))
    }

    /** Tin nằm lại trên thanh thông báo để đọc sau khi tắt chuông; mỗi sự cố một tin. loud = có tiếng báo thường. */
    fun record(c: Context, a: JSONObject, loud: Boolean) {
        createChannels(c)
        val id = a.optString("id")
        val open = Intent(c, MessagesActivity::class.java).putExtra("id", id)
        val tap = PendingIntent.getActivity(c, id.hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val text = listOf(Alert.status(a), Alert.details(a)).filter { it.isNotEmpty() }.joinToString("\n")
        val n = Notification.Builder(c, if (loud) INFO else RECORD).setSmallIcon(R.drawable.ic_app)
            .setContentTitle(Alert.marked(a))
            .setContentText(a.optString("detail").ifEmpty { a.optString("body") })
            .setStyle(Notification.BigTextStyle().bigText(text)).setContentIntent(tap)
            .setWhen(a.optLong("at")).setShowWhen(true).setOnlyAlertOnce(!loud).setVisibility(Notification.VISIBILITY_PUBLIC).setAutoCancel(false).build()
        manager(c).notify(id, 1, n)
    }
}
