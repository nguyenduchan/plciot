package net.dieukhientudong.plc

import android.content.Context
import android.media.AudioManager
import android.media.RingtoneManager
import android.net.Uri

/** Cài đặt chuông của riêng máy này (webapp không có): âm, rung, thời gian reo mỗi lần. */
object Ringing {
    /** Thời gian reo mỗi lần (giây). Trần dưới 3 phút vì chuông chạy trong dịch vụ ngắn (shortService). */
    val SECONDS = intArrayOf(30, 55, 120)

    private fun prefs(c: Context) = c.getSharedPreferences("ringing", Context.MODE_PRIVATE)

    fun vibrate(c: Context) = prefs(c).getBoolean("vibrate", true)
    fun setVibrate(c: Context, on: Boolean) = prefs(c).edit().putBoolean("vibrate", on).apply()

    fun seconds(c: Context) = prefs(c).getInt("seconds", 55).takeIf { it in SECONDS } ?: 55
    fun setSeconds(c: Context, value: Int) = prefs(c).edit().putInt("seconds", value).apply()

    /** null = âm báo thức mặc định của máy. */
    fun chosen(c: Context): Uri? = prefs(c).getString("sound", null)?.let(Uri::parse)
    fun setSound(c: Context, uri: Uri?) = prefs(c).edit().putString("sound", uri?.toString()).apply()

    /** Bật sẵn: để âm Báo thức nhỏ (hoặc lỡ bấm nút giảm) thì chuông chỉ còn rung, không đánh thức được. */
    fun boost(c: Context) = prefs(c).getBoolean("boost", true)
    fun setBoost(c: Context, on: Boolean) = prefs(c).edit().putBoolean("boost", on).apply()

    /** Đẩy âm Báo thức lên tối đa. Mức cũ ghi xuống đĩa trước: app bị tắt giữa chừng thì lần reo sau vẫn trả đúng. */
    fun raise(c: Context) {
        if (!boost(c)) return
        val audio = c.getSystemService(AudioManager::class.java)
        if (!prefs(c).contains("before")) prefs(c).edit().putInt("before", audio.getStreamVolume(AudioManager.STREAM_ALARM)).apply()
        set(audio, audio.getStreamMaxVolume(AudioManager.STREAM_ALARM))
    }

    /** Trả âm lượng về mức trước khi reo, kể cả khi người dùng bấm nút giảm cho bớt ồn trong lúc reo. */
    fun restore(c: Context) {
        val before = prefs(c).getInt("before", -1)
        if (before < 0) return
        set(c.getSystemService(AudioManager::class.java), before)
        prefs(c).edit().remove("before").apply()
    }

    private fun set(audio: AudioManager, level: Int) {
        try {
            audio.setStreamVolume(AudioManager.STREAM_ALARM, level, 0)
        } catch (_: SecurityException) {
            // chế độ im lặng toàn phần không cho đổi: giữ nguyên, vẫn còn rung và màn hình
        }
    }

    fun fallback(): Uri? = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM) ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)

    fun soundName(c: Context): String {
        val uri = chosen(c) ?: return "Mặc định của máy"
        return try {
            RingtoneManager.getRingtone(c, uri)?.getTitle(c) ?: "Âm đã chọn"
        } catch (_: Exception) {
            "Âm đã chọn"
        }
    }
}
