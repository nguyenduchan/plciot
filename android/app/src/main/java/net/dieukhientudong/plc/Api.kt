package net.dieukhientudong.plc

import android.content.Context
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/** Gọi /api/alerts/cb/android-…; chỉ tới máy chủ đóng cứng trong app. Kết quả trả về ở luồng nền. */
object Api {
    private val io = Executors.newSingleThreadExecutor()

    fun post(c: Context, path: String, body: JSONObject, done: (Int, JSONObject) -> Unit = { _, _ -> }) {
        val url = "${Store.server(c)}/api/alerts/cb/android-$path"
        io.execute {
            var status = 0
            var reply = JSONObject()
            try {
                val con = URL(url).openConnection() as HttpURLConnection
                con.requestMethod = "POST"
                con.connectTimeout = 10_000
                con.readTimeout = 10_000
                con.instanceFollowRedirects = false
                con.doOutput = true
                con.setRequestProperty("Content-Type", "application/json")
                con.outputStream.use { it.write(body.toString().toByteArray()) }
                status = con.responseCode
                val stream = if (status < 400) con.inputStream else con.errorStream
                reply = JSONObject(stream?.bufferedReader()?.use { it.readText() } ?: "{}")
                con.disconnect()
            } catch (_: Exception) {
                // mất mạng: status 0
            }
            done(status, reply)
        }
    }
}
