package net.dieukhientudong.plc

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView

/** Vài mảnh giao diện dùng chung cho màn chuông và danh sách tin. */
object Ui {
    /** Khung ngoài cùng chừa chỗ cho thanh trạng thái và thanh điều hướng; lề riêng đặt ở nội dung bên trong. */
    fun screen(c: Context, content: View, color: Int? = null) = FrameLayout(c).apply {
        fitsSystemWindows = true
        if (color != null) setBackgroundColor(color)
        addView(content)
    }

    fun column(c: Context) = LinearLayout(c).apply { orientation = LinearLayout.VERTICAL }

    fun text(c: Context, value: String, size: Float, color: Int? = null, bold: Boolean = false, center: Boolean = false) = TextView(c).apply {
        text = value
        textSize = size
        if (color != null) setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
        if (center) gravity = Gravity.CENTER
        setPadding(0, 8, 0, 16)
    }

    fun card(c: Context, content: View, color: Int) = column(c).apply {
        background = GradientDrawable().apply {
            setColor(color)
            cornerRadius = 32f
        }
        setPadding(36, 28, 36, 28)
        layoutParams = row().apply { topMargin = 24; bottomMargin = 12 }
        addView(content)
    }

    fun button(c: Context, value: String, onTap: () -> Unit) = Button(c).apply {
        text = value
        isAllCaps = false
        layoutParams = row().apply { topMargin = 24 }
        setOnClickListener { onTap() }
    }

    /** Đầu màn có nút ‹ bên trái để về màn cha. */
    fun backHeader(c: Context, title: String, onBack: () -> Unit) = LinearLayout(c).apply {
        gravity = Gravity.CENTER_VERTICAL
        addView(button(c, "‹", onBack).apply {
            textSize = 28f
            contentDescription = "Quay lại"
        }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = 24 })
        addView(text(c, title, 24f, bold = true), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
    }

    private fun row() = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
}
