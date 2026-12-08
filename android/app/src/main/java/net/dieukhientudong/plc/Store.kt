package net.dieukhientudong.plc

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** Dữ liệu nhỏ trên máy: khoá thiết bị, địa chỉ server, 100 cảnh báo gần nhất. */
object Store {
    private fun prefs(c: Context) = c.getSharedPreferences("plciot", Context.MODE_PRIVATE)

    fun key(c: Context): String? = prefs(c).getString("key", null)
    fun account(c: Context): String? = prefs(c).getString("account", null)
    fun server(c: Context): String = c.getString(R.string.server_url).substringBefore("/index.html").trimEnd('/')

    fun linked(c: Context, key: String, account: String) = prefs(c).edit().putString("key", key).putString("account", account).apply()
    fun unlink(c: Context) = prefs(c).edit().remove("key").remove("account").apply()

    /** Lần cuối liên lạc được máy chủ, và lần cuối đã nhắc mất kết nối (Watchdog). */
    fun contactedAt(c: Context): Long = prefs(c).getLong("contactedAt", 0L)
    fun contacted(c: Context, at: Long) = prefs(c).edit().putLong("contactedAt", at).remove("warnedAt").apply()
    fun warnedAt(c: Context): Long = prefs(c).getLong("warnedAt", 0L)
    fun warned(c: Context, at: Long) = prefs(c).edit().putLong("warnedAt", at).apply()

    /** Thêm hoặc cập nhật cảnh báo (theo id) và đưa lên đầu; giữ trạng thái đã nhận. */
    @Synchronized
    fun save(c: Context, alert: JSONObject): JSONObject {
        find(c, alert.optString("id"))?.let { if (it.optString("state").isNotEmpty()) alert.put("state", it.optString("state")) }
        put(c, alert, alert.optString("id"))
        return alert
    }

    @Synchronized
    fun mark(c: Context, id: String, state: String): JSONObject? {
        val found = find(c, id) ?: return null
        found.put("state", state)
        val old = messages(c)
        for (i in 0 until old.length()) if (old.getJSONObject(i).optString("id") == id) old.put(i, found)
        prefs(c).edit().putString("messages", old.toString()).apply()
        return found
    }

    fun find(c: Context, id: String): JSONObject? {
        if (id.isEmpty()) return null
        val all = messages(c)
        for (i in 0 until all.length()) if (all.getJSONObject(i).optString("id") == id) return all.getJSONObject(i)
        return null
    }

    private fun put(c: Context, first: JSONObject, id: String) {
        val old = messages(c)
        val next = JSONArray().put(first)
        for (i in 0 until old.length()) {
            val m = old.getJSONObject(i)
            if (next.length() < 100 && (id.isEmpty() || m.optString("id") != id)) next.put(m)
        }
        prefs(c).edit().putString("messages", next.toString()).apply()
    }

    fun messages(c: Context): JSONArray = JSONArray(prefs(c).getString("messages", "[]"))
}
