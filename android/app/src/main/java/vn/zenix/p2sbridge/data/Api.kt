package vn.zenix.p2sbridge.data

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.BufferedSink
import okio.source
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

class ApiException(msg: String, val code: Int = 0) : IOException(msg)

/** Thin client for the P2S Bridge server (same API the web app uses). */
class Api(private val ctx: Context) {
    private val prefs = ctx.getSharedPreferences("p2s", Context.MODE_PRIVATE)

    var baseUrl: String
        get() = prefs.getString("base", DEFAULT_URL) ?: DEFAULT_URL
        set(v) = prefs.edit().putString("base", v.trimEnd('/')).apply()

    val loggedIn: Boolean get() = prefs.getString("cookie", null) != null

    // keeps the "p2s" session cookie across app restarts
    private val jar = object : CookieJar {
        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
            cookies.firstOrNull { it.name == "p2s" }?.let {
                if (it.value.isEmpty()) prefs.edit().remove("cookie").apply()
                else prefs.edit().putString("cookie", it.value).apply()
            }
        }

        override fun loadForRequest(url: HttpUrl): List<Cookie> {
            val v = prefs.getString("cookie", null) ?: return emptyList()
            return listOf(Cookie.Builder().name("p2s").value(v).domain(url.host).path("/").build())
        }
    }

    val client: OkHttpClient = OkHttpClient.Builder()
        .cookieJar(jar)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.MINUTES)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    fun url(path: String) = baseUrl + path

    fun logoutLocal() = prefs.edit().remove("cookie").apply()

    private suspend fun call(method: String, path: String, body: JSONObject? = null): JSONObject = withContext(Dispatchers.IO) {
        val rb = when {
            body != null -> body.toString().toRequestBody(JSON)
            method == "GET" || method == "DELETE" -> null
            else -> "{}".toRequestBody(JSON)
        }
        val req = Request.Builder().url(url(path)).method(method, rb).build()
        client.newCall(req).execute().use { r ->
            val txt = r.body?.string().orEmpty()
            val j = runCatching { if (txt.trimStart().startsWith("[")) JSONObject().put("list", JSONArray(txt)) else JSONObject(txt) }.getOrElse { JSONObject() }
            if (r.code == 401 && path != "/api/login") logoutLocal()
            if (!r.isSuccessful) throw ApiException(j.optString("error").ifEmpty { "Lỗi ${r.code}" }, r.code)
            j
        }
    }

    suspend fun get(path: String) = call("GET", path)
    suspend fun post(path: String, body: JSONObject? = null) = call("POST", path, body)
    suspend fun delete(path: String) = call("DELETE", path)

    suspend fun login(server: String, password: String) {
        val u = server.trim().trimEnd('/')
        if (u.toHttpUrlOrNull() == null) throw ApiException("Địa chỉ server không hợp lệ")
        baseUrl = u
        post("/api/login", JSONObject().put("password", password))
        if (!loggedIn) throw ApiException("Server không trả về phiên đăng nhập")
    }

    suspend fun cmd(action: String, extra: JSONObject.() -> Unit = {}) =
        post("/api/printer/cmd", JSONObject().put("action", action).apply(extra))

    /** Upload a .3mf picked with the system file picker, reporting progress 0..1. */
    suspend fun upload(uri: Uri, onProgress: (Float) -> Unit): ServerFile = withContext(Dispatchers.IO) {
        val (name, size) = fileInfo(uri)
        val body = object : RequestBody() {
            override fun contentType() = "application/octet-stream".toMediaType()
            override fun contentLength() = size
            override fun writeTo(sink: BufferedSink) {
                ctx.contentResolver.openInputStream(uri)!!.source().use { src ->
                    var total = 0L
                    val buf = okio.Buffer()
                    while (true) {
                        val n = src.read(buf, 64 * 1024)
                        if (n < 0) break
                        sink.write(buf, n)
                        total += n
                        if (size > 0) onProgress(total.toFloat() / size)
                    }
                }
            }
        }
        val req = Request.Builder().url(url("/api/files?name=" + Uri.encode(name))).put(body).build()
        client.newCall(req).execute().use { r ->
            val j = runCatching { JSONObject(r.body?.string().orEmpty()) }.getOrElse { JSONObject() }
            if (!r.isSuccessful) throw ApiException(j.optString("error").ifEmpty { "Tải lên lỗi ${r.code}" }, r.code)
            Parse.serverFile(j)
        }
    }

    fun fileInfo(uri: Uri): Pair<String, Long> {
        var name = "model.3mf"
        var size = -1L
        ctx.contentResolver.query(uri, null, null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                c.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let { name = c.getString(it) ?: name }
                c.getColumnIndex(OpenableColumns.SIZE).takeIf { it >= 0 }?.let { if (!c.isNull(it)) size = c.getLong(it) }
            }
        }
        return name to size
    }

    fun openLive(listener: WebSocketListener): WebSocket {
        val ws = baseUrl.replaceFirst("https://", "wss://").replaceFirst("http://", "ws://") + "/ws/client"
        return client.newWebSocket(Request.Builder().url(ws).build(), listener)
    }

    companion object {
        const val DEFAULT_URL = "https://bambu.zenix.vn"
        private val JSON = "application/json; charset=utf-8".toMediaType()
    }
}
