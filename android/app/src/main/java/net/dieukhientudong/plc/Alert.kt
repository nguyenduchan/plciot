package net.dieukhientudong.plc

import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Một cảnh báo lưu trên máy. Các lần nhắc của cùng sự cố gộp vào một bản ghi. */
object Alert {
    fun fromPush(data: Map<String, String>, at: Long): JSONObject {
        val a = JSONObject()
        for (k in listOf("title", "body", "station", "fault", "detail", "time", "gateway", "code", "ref")) a.put(k, data[k].orEmpty())
        a.put("urgent", data["urgent"] == "1").put("canAck", data["canAck"] == "1")
        a.put("attempt", data["attempt"]?.toIntOrNull() ?: 1).put("at", at).put("state", "")
        a.put("id", data["event"].orEmpty().ifEmpty { "t$at" })
        return a
    }

    fun local(title: String, body: String, at: Long = System.currentTimeMillis()) = fromPush(mapOf("title" to title, "body" to body), at)

    fun parse(raw: String?): JSONObject = try { JSONObject(raw!!) } catch (_: Exception) { local("Cảnh báo", "") }

    fun stamp(at: Long): String = SimpleDateFormat("HH:mm:ss dd/MM", Locale.ROOT).format(Date(at))

    /** Một dòng: nơi lắp và sự cố. */
    fun headline(a: JSONObject): String = listOf(a.optString("station"), a.optString("fault")).filter { it.isNotEmpty() }.joinToString(": ")
        .ifEmpty { a.optString("title") }

    /** Dòng đầu kèm biểu tượng mức; bản ghi chỉ có tiêu đề đã sẵn biểu tượng. */
    fun marked(a: JSONObject): String = if (a.optString("station").isEmpty()) headline(a) else "${if (a.optBoolean("urgent")) "🔴" else "⚠"} ${headline(a)}"

    /** Toàn bộ chi tiết, mỗi mục một dòng. Bản tin cũ / chuông thử chỉ có phần thân. */
    fun details(a: JSONObject): String {
        val rows = listOf("Nơi lắp" to a.optString("station"), "Gateway" to a.optString("gateway"), "Sự cố" to a.optString("fault"),
            "Chi tiết" to a.optString("detail"), "Xảy ra lúc" to a.optString("time"), "Mã" to a.optString("code")).filter { it.second.isNotEmpty() }
        return if (rows.isEmpty()) a.optString("body") else rows.joinToString("\n") { "${it.first}: ${it.second}" }
    }

    fun status(a: JSONObject): String = when (a.optString("state")) {
        "acked" -> "✅ Đã nhận trên máy này"
        "closed" -> "Cảnh báo đã đóng"
        else -> if (a.optInt("attempt", 1) > 1) "Đã nhắc ${a.optInt("attempt")} lần" else ""
    }
}
