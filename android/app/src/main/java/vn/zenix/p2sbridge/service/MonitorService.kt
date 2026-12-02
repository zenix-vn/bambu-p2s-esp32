package vn.zenix.p2sbridge.service

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import vn.zenix.p2sbridge.data.Api
import vn.zenix.p2sbridge.data.Parse
import vn.zenix.p2sbridge.data.PrinterStatus

/**
 * Keeps one WebSocket to the server while the app is in the background, shows the print progress as an
 * ongoing notification and turns server events (done, failed, paused, HMS…) into phone notifications.
 * The phone may have no Google services, so there is no FCM: the connection itself is the push channel.
 * Events missed while offline are fetched from /api/events when the socket comes back.
 */
class MonitorService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var api: Api
    private var ws: WebSocket? = null
    private var retry: Job? = null
    private var backoff = 3_000L
    private var conn = false
    private var deviceOnline = false
    private var status: PrinterStatus? = null
    private var shownKey = ""
    private var netCb: ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        api = Api(this)
        Notifs.ensureChannels(this)
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        ServiceCompat.startForeground(this, Notifs.ID_MONITOR, Notifs.monitor(this, view()), type)
        running = true
        watchNetwork()
        connect()
        // the countdowns and "finish at" time in the ongoing notification move even without new status
        scope.launch { while (true) { delay(30_000); refresh(force = true) } }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!api.loggedIn || !Monitor.enabled(this)) { stopSelf(); return START_NOT_STICKY }
        if (intent?.action == ACTION_RECONNECT && !conn) { backoff = 3_000L; reconnectNow() }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        runCatching { StatusWidget.refreshStored(this) }
        scope.cancel()
        retry?.cancel()
        ws?.close(1000, null)
        ws = null
        netCb?.let { runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) } }
        super.onDestroy()
    }

    private fun view() = Notifs.MonitorView(conn, deviceOnline, status)

    private fun refresh(force: Boolean = false) {
        val v = view()
        val p = v.status
        // only touch the notification when something visible changed (status arrives every second or so)
        val key = "${v.conn}|${v.deviceOnline}|${p?.online}|${p?.paused}|${p?.state}|${p?.pct}|${p?.remain}|${p?.layer}|${p?.light}|" +
            "${p?.task}|${p?.hv?.phase}|${p?.problems?.size}|${p?.noz?.toInt()}|${p?.bed?.toInt()}|${p?.cham?.toInt()}"
        if (!force && key == shownKey) return
        shownKey = key
        runCatching { NotificationManagerCompat.from(this).notify(Notifs.ID_MONITOR, Notifs.monitor(this, v)) }
        Monitor.publish(this, v)
    }

    // ------------------------------------------------------------ connection
    private fun connect() {
        if (ws != null || !api.loggedIn) return
        ws = api.openLive(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                scope.launch { if (ws === webSocket) { conn = true; backoff = 3_000L; refresh() } }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                scope.launch { if (ws === webSocket) runCatching { handle(JSONObject(text)) } }
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { scope.launch { dropped(webSocket, null) } }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { scope.launch { dropped(webSocket, response?.code) } }
        })
    }

    private fun dropped(s: WebSocket, code: Int?) {
        if (ws !== s) return
        ws = null
        conn = false
        refresh()
        if (code == 401) { api.logoutLocal(); stopSelf(); return }
        retry?.cancel()
        retry = scope.launch { delay(backoff); backoff = (backoff * 2).coerceAtMost(60_000L); connect() }
    }

    private fun reconnectNow() {
        retry?.cancel()
        ws?.cancel()
        ws = null
        connect()
    }

    private fun watchNetwork() {
        val cm = getSystemService(ConnectivityManager::class.java)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                scope.launch { if (!conn) { backoff = 3_000L; reconnectNow() } }
            }
        }
        runCatching { cm.registerDefaultNetworkCallback(cb); netCb = cb }
    }

    // ------------------------------------------------------------ messages
    private fun handle(m: JSONObject) {
        when (m.optString("t")) {
            "snapshot" -> {
                status = Parse.status(m.optJSONObject("status"))
                deviceOnline = Parse.device(m.optJSONObject("device")).online
                refresh()
                catchUp(m.optLong("lastEventId"))
            }
            "status" -> { status = Parse.status(m.optJSONObject("status")); refresh() }
            "device" -> { deviceOnline = Parse.device(m.optJSONObject("device")).online; refresh() }
            "event" -> m.optJSONObject("ev")?.let { onEvent(parseEvent(it), live = true) }
        }
    }

    private fun parseEvent(o: JSONObject) = PrinterEvent(
        o.optLong("id"), o.optLong("at"), o.optString("event"), o.optString("title"), o.optString("text"),
        o.optString("task"), o.optLong("photoAt"),
        o.optJSONObject("data")?.optString("kind").orEmpty(), o.optJSONObject("data")?.optString("suggestion").orEmpty(),
    )

    /** After (re)connecting: show events that happened while the phone was offline (at most the last 12 h). */
    private fun catchUp(serverLast: Long) {
        val seen = Monitor.lastEvent(this)
        if (seen == 0L || serverLast < seen) { Monitor.setLastEvent(this, serverLast); return } // first run or server data reset
        if (serverLast == seen) return
        scope.launch {
            val list = runCatching {
                val a = api.get("/api/events?since=$seen").optJSONArray("events")
                (0 until (a?.length() ?: 0)).map { parseEvent(a!!.getJSONObject(it)) }
            }.getOrDefault(emptyList())
            val cutoff = System.currentTimeMillis() - 12 * 3600_000L
            list.filter { it.id > seen && it.at > cutoff }.forEach { onEvent(it, live = false) }
            Monitor.setLastEvent(this@MonitorService, maxOf(serverLast, Monitor.lastEvent(this@MonitorService)))
        }
    }

    private fun onEvent(ev: PrinterEvent, live: Boolean) {
        val seen = Monitor.lastEvent(this)
        val isNew = ev.id > seen
        // the same event comes again once its camera photo is ready: update it quietly if it is still shown
        if (!isNew && !(ev.photoAt > 0 && Notifs.isActive(this, Notifs.eventId(ev)))) return
        if (isNew) Monitor.setLastEvent(this, ev.id)
        scope.launch {
            val photo = if (ev.photoAt > 0) loadPhoto(ev.photoAt) else null
            Notifs.postEvent(this@MonitorService, ev, photo, silent = !isNew || !live && System.currentTimeMillis() - ev.at > 30 * 60_000L)
        }
    }

    private suspend fun loadPhoto(at: Long): Bitmap? = withContext(Dispatchers.IO) {
        runCatching {
            api.client.newCall(Request.Builder().url(api.url("/api/snapshot.jpg?t=$at")).build()).execute().use { r ->
                if (!r.isSuccessful) return@use null
                val bytes = r.body?.bytes() ?: return@use null
                val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
                var sample = 1
                while (o.outWidth / sample > 1280) sample *= 2   // 1080p snapshot -> ~960 px, plenty for a notification
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
            }
        }.getOrNull()
    }

    companion object {
        const val ACTION_RECONNECT = "vn.zenix.p2sbridge.RECONNECT"
        @Volatile var running = false
    }
}

/** Starting / stopping the monitor and the small bits of state it keeps in preferences. */
object Monitor {
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("p2s", Context.MODE_PRIVATE)

    fun enabled(ctx: Context) = prefs(ctx).getBoolean("notify_on", true)
    fun setEnabled(ctx: Context, on: Boolean) {
        prefs(ctx).edit().putBoolean("notify_on", on).apply()
        if (on) start(ctx) else stop(ctx)
    }

    fun lastEvent(ctx: Context) = prefs(ctx).getLong("last_event", 0L)
    fun setLastEvent(ctx: Context, id: Long) = prefs(ctx).edit().putLong("last_event", id).apply()

    fun start(ctx: Context, reconnect: Boolean = false) {
        if (!enabled(ctx) || !Api(ctx).loggedIn) return
        val i = Intent(ctx, MonitorService::class.java)
        if (reconnect) i.action = MonitorService.ACTION_RECONNECT
        runCatching { ContextCompat.startForegroundService(ctx, i) }
    }

    fun stop(ctx: Context) {
        ctx.stopService(Intent(ctx, MonitorService::class.java))
    }

    /** every visible change also goes to the home-screen widget */
    fun publish(ctx: Context, v: Notifs.MonitorView) {
        runCatching { StatusWidget.update(ctx, v) }
    }
}
