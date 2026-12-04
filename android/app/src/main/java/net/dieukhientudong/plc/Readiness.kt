package net.dieukhientudong.plc

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioManager
import android.os.Build
import android.os.PowerManager

/** Những điều kiện để chuông kêu được khi đang ngủ. */
object Readiness {
    fun notifications(c: Context) = (Build.VERSION.SDK_INT < 33 || c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
        Notices.manager(c).areNotificationsEnabled()
    /** Kênh chuông khẩn còn bật ở mức cao (người dùng hạ mức thì không hiện toàn màn hình được). */
    fun channel(c: Context): Boolean {
        Notices.createChannels(c)
        return (Notices.manager(c).getNotificationChannel(Notices.ALARM)?.importance ?: 0) >= NotificationManager.IMPORTANCE_HIGH
    }
    fun fullScreen(c: Context) = Build.VERSION.SDK_INT < 34 || c.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()
    /** Chỉ để gợi ý: không bắt buộc và app không tự xin miễn trừ (chính sách Play). */
    fun battery(c: Context) = c.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(c.packageName)
    /** Phải từ 1/3 thang trở lên: nhiều máy không cho kéo âm Báo thức về 0 nên "lớn hơn 0" không nói lên gì. */
    fun volume(c: Context): Boolean {
        if (Ringing.boost(c)) return true   // lúc reo app tự đẩy lên tối đa
        val audio = c.getSystemService(AudioManager::class.java)
        return audio.getStreamVolume(AudioManager.STREAM_ALARM) * 3 >= audio.getStreamMaxVolume(AudioManager.STREAM_ALARM)
    }
    fun ok(c: Context) = Store.key(c) != null && notifications(c) && channel(c) && fullScreen(c) && volume(c)
}
