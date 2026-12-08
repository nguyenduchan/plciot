package net.dieukhientudong.plc

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.media.AudioManager
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.Switch
import android.widget.Toast
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject

/** Cài đặt cảnh báo của app: liên kết tài khoản, cấp quyền, chỉnh chuông của máy, thử chuông, xem tin đã nhận. */
class HomeActivity : Activity() {
    private var shown: ScrollView? = null
    private var position = 0
    private var slider: SeekBar? = null
    private var dragging = false
    /** Âm lượng đổi từ ngoài (nút cứng, bảng âm lượng) → thanh kéo và trạng thái sẵn sàng phải theo kịp. */
    private val volumeWatch = object : ContentObserver(Handler(Looper.getMainLooper())) {
        override fun onChange(selfChange: Boolean) {
            val now = getSystemService(AudioManager::class.java).getStreamVolume(AudioManager.STREAM_ALARM)
            if (!dragging && slider?.progress != now) draw()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Notices.createChannels(this)
        handle(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    override fun onResume() {
        super.onResume()
        contentResolver.registerContentObserver(Settings.System.CONTENT_URI, true, volumeWatch)
        Watchdog.start(this)
        draw()
    }

    override fun onPause() {
        super.onPause()
        contentResolver.unregisterContentObserver(volumeWatch)
        position = shown?.scrollY ?: 0
    }

    private fun handle(intent: Intent) {
        val data = intent.data ?: return
        if (data.scheme != "plciot" || data.host != "link") return
        // chỉ nhận mã; địa chỉ server đóng cứng trong app, đường liên kết lạ không đổi được
        val code = data.getQueryParameter("code") ?: return
        intent.data = null
        if (FirebaseApp.getApps(applicationContext).isEmpty()) {
            say("Bản này chưa gắn Firebase nên chưa nhận được tin đẩy.")
            return
        }
        // trang web bất kỳ cũng mở được plciot://link: phải hỏi, tránh máy bị gắn vào tài khoản của người khác
        AlertDialog.Builder(this).setTitle("Liên kết điện thoại này?")
            .setMessage("Điện thoại sẽ nhận cảnh báo của tài khoản đã tạo đường liên kết. Chỉ đồng ý nếu bạn vừa bấm trong trang Điều khiển tự động của mình.\n\n" +
                "Mã nhận tin đẩy và tên máy được gửi tới plc.dieukhientudong.net; nội dung cảnh báo đi qua dịch vụ đẩy Firebase của Google.")
            .setPositiveButton("Đồng ý liên kết") { _, _ -> link(code) }
            .setNegativeButton("Không", null).show()
    }

    private fun link(code: String) {
        val app = applicationContext
        FirebaseMessaging.getInstance().isAutoInitEnabled = true
        FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
            if (!task.isSuccessful) {
                say("Chưa lấy được mã đẩy của Google. Kiểm tra mạng rồi tạo liên kết mới.")
                return@addOnCompleteListener
            }
            val body = JSONObject().put("code", code).put("push", task.result).put("device", "${Build.MANUFACTURER} ${Build.MODEL}")
            Api.post(app, "register", body) { status, reply ->
                if (status == 200) {
                    Store.linked(app, reply.getString("key"), reply.optString("account"))
                    Watchdog.start(app)
                }
                runOnUiThread {
                    say(if (status == 200) "Đã liên kết tài khoản ${reply.optString("account")}." else "Không liên kết được. Tạo liên kết mới trên webapp rồi thử lại.")
                    draw()
                }
            }
        }
    }

    private fun say(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    private fun draw() {
        shown?.let { position = it.scrollY }
        val box = Ui.column(this).apply { setPadding(44, 24, 44, 60) }
        box.addView(Ui.backHeader(this, "Cài đặt cảnh báo") { back() })
        val missing = listOf(Store.key(this) != null, Readiness.notifications(this), Readiness.channel(this), Readiness.fullScreen(this), Readiness.volume(this)).count { !it }
        box.addView(Ui.text(this, if (missing == 0) "✅ Máy này sẵn sàng đổ chuông." else "⚠ Còn $missing mục cần làm để chuông kêu được.", 17f, bold = true))
        box.addView(Ui.button(this, "Mở bảng điều khiển") { startActivity(Web.intent(this)) })
        account(box)
        permissions(box)
        sound(box)
        tests(box)
        other(box)
        val scroll = ScrollView(this).apply { addView(box) }
        val at = position
        setContentView(Ui.screen(this, scroll))
        scroll.post { scroll.scrollTo(0, at) }   // vẽ lại sau khi đổi một mục thì giữ chỗ đang xem
        shown = scroll
    }

    /** Màn cha là bảng điều khiển: mở từ đó thì đóng là về; mở thẳng từ biểu tượng app thì phải tự mở nó. */
    private fun back() {
        if (isTaskRoot) startActivity(Web.intent(this))
        finish()
    }

    private fun title(box: LinearLayout, value: String) = box.addView(Ui.text(this, value, 20f, bold = true).apply { setPadding(0, 48, 0, 4) })

    private fun note(box: LinearLayout, value: String) = box.addView(Ui.text(this, value, 14f))

    /** Một điều kiện: trạng thái hiện tại + nút làm ngay. */
    private fun item(box: LinearLayout, ok: Boolean, name: String, hint: String, action: String, optional: Boolean = false, onTap: () -> Unit) {
        val mark = if (ok) "✅" else if (optional) "○" else "⚠"
        box.addView(Ui.text(this, "$mark $name", 16f, bold = true).apply { setPadding(0, 28, 0, 0) })
        note(box, hint)
        if (!ok) box.addView(Ui.button(this, action, onTap))
    }

    private fun account(box: LinearLayout) {
        title(box, "Tài khoản")
        val key = Store.key(this)
        if (key == null) {
            note(box, "⚠ Chưa liên kết: máy chưa nhận được cảnh báo. Đăng nhập trên bảng điều khiển, bật ô đồng ý, tạo liên kết rồi chạm vào nó.")
            box.addView(Ui.button(this, "Liên kết với tài khoản") { startActivity(Web.alerts(this)) })
        } else {
            note(box, "✅ Đã liên kết: ${Store.account(this)}")
            note(box, "Máy tự kiểm tra kết nối mỗi 15 phút; mất mạng lâu hơn thì kêu và nhắc lại mỗi 30 phút.")
            box.addView(Ui.button(this, "Chọn cảnh báo và người nhận") { startActivity(Web.alerts(this)) })
        }
        if (FirebaseApp.getApps(this).isEmpty()) note(box, "Bản thử chưa gắn Firebase: chỉ nghe thử chuông được, chưa nhận cảnh báo từ server.")
    }

    private fun permissions(box: LinearLayout) {
        title(box, "Quyền")
        item(box, Readiness.notifications(this), "Thông báo", "Bắt buộc để nhận cảnh báo.", "Cho phép thông báo") {
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), ASK_NOTIFY)
            } else notificationSettings()
        }
        item(box, Readiness.channel(this), "Kênh chuông cảnh báo khẩn", "Phải bật và để mức cao.", "Bật lại kênh chuông") { channelSettings(Notices.ALARM) }
        if (Build.VERSION.SDK_INT >= 34) {
            item(box, Readiness.fullScreen(this), "Hiện toàn màn hình khi khoá máy", "Để màn đỏ bật lên lúc đang ngủ.", "Cho phép toàn màn hình") {
                open(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT)
            }
        }
        item(box, Readiness.battery(this), "Không bị tối ưu pin", "Không bắt buộc. Bật nếu chuông đến trễ: chọn app này, đặt Không tối ưu.", "Mở cài đặt pin", optional = true) {
            launch(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
        box.addView(Ui.button(this, "Chế độ Không làm phiền (cho phép Báo thức)") { launch(Intent("android.settings.ZEN_MODE_SETTINGS")) })
        box.addView(Ui.button(this, "Cài đặt khác của app (tự khởi chạy, ngủ sâu…)") { open(Settings.ACTION_APPLICATION_DETAILS_SETTINGS) })
    }

    private fun sound(box: LinearLayout) {
        title(box, "Chuông")
        val audio = getSystemService(AudioManager::class.java)
        val volume = audio.getStreamVolume(AudioManager.STREAM_ALARM)
        val top = audio.getStreamMaxVolume(AudioManager.STREAM_ALARM)
        val loud = Readiness.volume(this)
        box.addView(Ui.text(this, (if (loud) "✅" else "⚠") + " Âm lượng chuông (âm lượng Báo thức): $volume/$top", 16f, bold = true))
        if (!loud) note(box, "Đang quá nhỏ để đánh thức. Kéo thanh dưới sang phải, hoặc bật mục tự đẩy âm lượng.")
        @Suppress("UseSwitchCompatOrMaterialCode")
        box.addView(Switch(this).apply {
            text = "Khi đổ chuông tự đẩy lên tối đa, xong trả về mức cũ"
            textSize = 16f
            setPadding(0, 16, 0, 16)
            isChecked = Ringing.boost(this@HomeActivity)
            setOnCheckedChangeListener { _, on ->
                Ringing.setBoost(this@HomeActivity, on)
                draw()
            }
        })
        box.addView(SeekBar(this).apply {
            slider = this
            max = top
            progress = volume
            setPadding(24, 16, 24, 16)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(bar: SeekBar, value: Int, fromUser: Boolean) {
                    if (!fromUser) return
                    try {
                        audio.setStreamVolume(AudioManager.STREAM_ALARM, value, 0)
                    } catch (_: SecurityException) {
                        say("Máy đang ở chế độ không cho đổi âm lượng.")
                    }
                }
                override fun onStartTrackingTouch(bar: SeekBar) { dragging = true }
                override fun onStopTrackingTouch(bar: SeekBar) {
                    dragging = false
                    draw()
                }
            })
        })
        box.addView(Ui.button(this, "Âm chuông: ${Ringing.soundName(this)}") { pickSound() })
        @Suppress("UseSwitchCompatOrMaterialCode")
        box.addView(Switch(this).apply {
            text = "Rung khi đổ chuông"
            textSize = 16f
            setPadding(0, 32, 0, 16)
            isChecked = Ringing.vibrate(this@HomeActivity)
            setOnCheckedChangeListener { _, on -> Ringing.setVibrate(this@HomeActivity, on) }
        })
        box.addView(Ui.button(this, "Mỗi lần reo: ${length(Ringing.seconds(this))}") {
            AlertDialog.Builder(this).setTitle("Mỗi lần reo bao lâu")
                .setSingleChoiceItems(Ringing.SECONDS.map { length(it) }.toTypedArray(), Ringing.SECONDS.indexOf(Ringing.seconds(this))) { dialog, which ->
                    Ringing.setSeconds(this, Ringing.SECONDS[which])
                    dialog.dismiss()
                    draw()
                }.show()
        })
        note(box, "Cảnh báo khẩn chưa ai bấm Đã nhận thì máy chủ gửi lại mỗi phút.")
        box.addView(Ui.button(this, "Âm báo của tin cảnh báo thường") { channelSettings(Notices.INFO) })
    }

    private fun length(seconds: Int) = if (seconds < 60) "$seconds giây" else if (seconds % 60 == 0) "${seconds / 60} phút" else "$seconds giây"

    private fun pickSound() {
        val pick = Intent(RingtoneManager.ACTION_RINGTONE_PICKER)
            .putExtra(RingtoneManager.EXTRA_RINGTONE_TYPE, RingtoneManager.TYPE_ALARM)
            .putExtra(RingtoneManager.EXTRA_RINGTONE_TITLE, "Âm chuông cảnh báo")
            .putExtra(RingtoneManager.EXTRA_RINGTONE_SHOW_SILENT, false)
            .putExtra(RingtoneManager.EXTRA_RINGTONE_SHOW_DEFAULT, true)
            .putExtra(RingtoneManager.EXTRA_RINGTONE_DEFAULT_URI, Ringing.fallback())
            .putExtra(RingtoneManager.EXTRA_RINGTONE_EXISTING_URI, Ringing.chosen(this) ?: Ringing.fallback())
        try {
            startActivityForResult(pick, PICK_SOUND)
        } catch (_: Exception) {
            say("Máy không có bảng chọn âm chuông.")
        }
    }

    @Deprecated("Activity thường, không dùng thư viện AndroidX")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != PICK_SOUND || resultCode != RESULT_OK) return
        val uri = if (Build.VERSION.SDK_INT >= 33) {
            data?.getParcelableExtra(RingtoneManager.EXTRA_RINGTONE_PICKED_URI, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            data?.getParcelableExtra<Uri>(RingtoneManager.EXTRA_RINGTONE_PICKED_URI)
        }
        Ringing.setSound(this, uri?.takeIf { it != Ringing.fallback() })
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        // đã từ chối hẳn thì Android không hỏi nữa: đưa thẳng tới trang cài đặt
        if (requestCode == ASK_NOTIFY && grantResults.firstOrNull() == PackageManager.PERMISSION_DENIED &&
            Build.VERSION.SDK_INT >= 33 && !shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) notificationSettings()
        draw()
    }

    private fun tests(box: LinearLayout) {
        title(box, "Thử chuông")
        box.addView(Ui.button(this, "Nghe thử ngay trên máy") {
            val alert = Alert.local("THỬ CHUÔNG", "Chuông thử trên máy, không phải sự cố.").toString()
            startForegroundService(Intent(this, AlarmService::class.java).putExtra("alert", alert))
            startActivity(Intent(this, AlarmActivity::class.java).putExtra("alert", alert))
        })
        box.addView(Ui.button(this, "Thử sau 15 giây (khoá máy ngay)") {
            val alert = Alert.local("THỬ CHUÔNG", "Chuông thử hẹn giờ, không phải sự cố.").toString()
            startForegroundService(Intent(this, AlarmService::class.java).putExtra("delayMs", 15_000L).putExtra("alert", alert))
            say("Khoá màn hình ngay, chuông sẽ reo sau 15 giây.")
        })
        val key = Store.key(this) ?: return
        box.addView(Ui.button(this, "Thử chuông gửi từ máy chủ") {
            Api.post(applicationContext, "test", JSONObject().put("key", key)) { status, _ ->
                runOnUiThread {
                    say(when (status) {
                        200 -> "Máy chủ đã gửi chuông thử."
                        429 -> "Vừa gửi rồi, chờ vài giây."
                        401 -> "Liên kết không còn hiệu lực. Hãy liên kết lại."
                        else -> "Chưa gửi được. Kiểm tra mạng rồi thử lại."
                    })
                }
            }
        })
    }

    private fun other(box: LinearLayout) {
        title(box, "Khác")
        box.addView(Ui.button(this, "📋 Xem tin cảnh báo đã nhận") { startActivity(Intent(this, MessagesActivity::class.java)) })
        box.addView(Ui.button(this, "Chính sách quyền riêng tư") { browse("privacy.html") })
        box.addView(Ui.button(this, "Xoá tài khoản và dữ liệu") { browse("privacy.html#xoa-du-lieu") })
        val key = Store.key(this) ?: return
        box.addView(Ui.button(this, "Bỏ liên kết máy này") {
            AlertDialog.Builder(this).setTitle("Bỏ liên kết?").setMessage("Máy này sẽ không còn đổ chuông cảnh báo.")
                .setPositiveButton("Bỏ liên kết") { _, _ ->
                    Api.post(applicationContext, "unlink", JSONObject().put("key", key))
                    Watchdog.stop(this)
                    Store.unlink(this)
                    draw()
                }.setNegativeButton("Không", null).show()
        })
    }

    private fun browse(page: String) = launch(Intent(Intent.ACTION_VIEW, Uri.parse("${Store.server(this)}/$page")))

    private fun notificationSettings() = launch(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))

    private fun channelSettings(id: String) = launch(Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName).putExtra(Settings.EXTRA_CHANNEL_ID, id))

    private fun open(action: String) {
        try {
            startActivity(Intent(action, Uri.parse("package:$packageName")))
        } catch (_: Exception) {
            launch(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        }
    }

    private fun launch(intent: Intent) {
        try {
            startActivity(intent)
        } catch (_: Exception) {
            say("Máy không mở được mục này.")
        }
    }

    private companion object {
        const val ASK_NOTIFY = 1
        const val PICK_SOUND = 2
    }
}
