package net.dieukhientudong.plc

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator

/** Chuông lặp qua âm lượng Báo thức + rung, tự tắt sau thời gian đã chọn (Ringing; server sẽ gửi lại nếu chưa ai nhận). */
class AlarmService : Service() {
    private var player: MediaPlayer? = null
    private var wake: PowerManager.WakeLock? = null
    private val timer = Handler(Looper.getMainLooper())

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val raw = intent?.getStringExtra("alert")
        val alert = Alert.parse(raw)
        Notices.createChannels(this)
        val delay = intent?.getLongExtra("delayMs", 0L) ?: 0L
        if (delay > 0) {
            // thử tại máy: chờ để người dùng kịp khoá màn hình, rồi chạy như một cảnh báo vừa tới
            val waiting = Notification.Builder(this, Notices.ALARM).setSmallIcon(R.drawable.ic_app).setContentTitle("Sắp đổ chuông thử").setContentText("Khoá màn hình ngay bây giờ.").build()
            foreground(ID_WAIT, waiting)
            hold(delay)
            val later = Intent(intent).apply { removeExtra("delayMs") }
            timer.removeCallbacksAndMessages(null)
            timer.postDelayed({ onStartCommand(later, 0, startId) }, delay)
            return START_NOT_STICKY
        }
        val screen = Intent(this, AlarmActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra("alert", alert.toString())
        val full = PendingIntent.getActivity(this, 1, screen, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = Notification.Builder(this, Notices.ALARM).setSmallIcon(R.drawable.ic_app).setContentTitle(Alert.headline(alert)).setContentText(alert.optString("detail").ifEmpty { alert.optString("body") })
            .setStyle(Notification.BigTextStyle().bigText(Alert.details(alert)))
            .setCategory(Notification.CATEGORY_ALARM).setOngoing(true).setContentIntent(full).setFullScreenIntent(full, true).build()
        foreground(ID, n)
        ring()
        timer.removeCallbacksAndMessages(null)
        timer.postDelayed({ stopSelf() }, ringMs())   // nội dung vẫn nằm trên thanh thông báo
        return START_NOT_STICKY
    }

    private fun foreground(id: Int, n: Notification) {
        if (Build.VERSION.SDK_INT >= 34) startForeground(id, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE) else startForeground(id, n)
    }

    /** Dịch vụ ngắn: Android cho khoảng 3 phút; chuông tối đa 2 phút, nhưng nhiều cảnh báo dồn lại thì phải dừng khi được báo. */
    override fun onTimeout(startId: Int) = stopSelf()

    private fun hold(ms: Long) {
        wake?.let { if (it.isHeld) it.release() }
        wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "plciot:alarm").also { it.acquire(ms + 5_000) }
    }

    private fun ringMs() = Ringing.seconds(this) * 1000L

    /** null = không phát được âm này (tệp đã xoá, không có quyền đọc…). */
    private fun play(sound: Uri?): MediaPlayer? {
        if (sound == null) return null
        val next = MediaPlayer()
        return try {
            next.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            next.setDataSource(this, sound)
            next.isLooping = true
            next.prepare()
            next.start()
            next
        } catch (_: Exception) {
            next.release()
            null
        }
    }

    private fun ring() {
        hold(ringMs())
        Ringing.raise(this)
        if (player == null) player = play(Ringing.chosen(this)) ?: play(Ringing.fallback())   // hỏng cả hai thì vẫn còn rung và màn hình
        if (!Ringing.vibrate(this)) return
        @Suppress("DEPRECATION")
        getSystemService(Vibrator::class.java).vibrate(VibrationEffect.createWaveform(longArrayOf(0, 800, 600), 0),
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build())
    }

    override fun onDestroy() {
        timer.removeCallbacksAndMessages(null)
        player?.release()
        player = null
        Ringing.restore(this)
        @Suppress("DEPRECATION")
        getSystemService(Vibrator::class.java).cancel()
        wake?.let { if (it.isHeld) it.release() }
        wake = null
        super.onDestroy()
    }

    companion object {
        private const val ID = 7001
        private const val ID_WAIT = 7002
    }
}
