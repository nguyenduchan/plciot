package net.dieukhientudong.plc

import android.content.Context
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
