package net.dieukhientudong.plc

import android.content.Context
import android.content.Intent
import android.net.Uri
import com.google.androidbrowserhelper.trusted.LauncherActivity

/** Mở webapp. Phải có NEW_TASK: thiếu cờ này LauncherActivity tự khởi động lại rồi đóng luôn, không mở được trình duyệt. */
object Web {
    fun intent(c: Context) = Intent(c, LauncherActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    /** Mở thẳng khung Cảnh báo của webapp (alert-settings.js): liên kết tài khoản, chọn cảnh báo, mời người nhận. */
    fun alerts(c: Context): Intent = intent(c).setData(Uri.parse("${c.getString(R.string.server_url)}&panel=alerts"))
    /** Mở gateway có cảnh báo này và cuộn tới cảm biến báo lỗi (notif.js, ?goto=). */
    fun point(c: Context, event: Long): Intent = intent(c).setData(Uri.parse("${c.getString(R.string.server_url)}&goto=$event"))
}
