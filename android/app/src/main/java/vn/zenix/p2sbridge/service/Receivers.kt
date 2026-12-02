package vn.zenix.p2sbridge.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.widget.Toast
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import vn.zenix.p2sbridge.data.Api

/** Buttons on the notifications and the widget: pause / resume / chamber light. */
class ActionReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val app = ctx.applicationContext
        if (intent.action == AI_APPLY) { applySuggestion(app, intent); return }
        val (cmd, done) = when (intent.action) {
            PAUSE -> "pause" to "Đã gửi lệnh tạm dừng"
            RESUME -> "resume" to "Đã gửi lệnh tiếp tục"
            LIGHT_ON, LIGHT_OFF -> "light" to null
            else -> return
        }
        val pending = goAsync()
        scope.launch {
            val err = runCatching {
                Api(app).cmd(cmd) {
                    if (cmd == "pause") put("confirm", true)
                    if (cmd == "light") put("on", intent.action == LIGHT_ON)
                }
            }.exceptionOrNull()
            withContext(Dispatchers.Main) {
                val msg = err?.let { "Lỗi: ${it.message}" } ?: done
                if (msg != null) Toast.makeText(app, msg, Toast.LENGTH_SHORT).show()
            }
            pending.finish()
        }
    }

    /** "Apply" on an AI suggestion notification: the server checks the limits and sends the commands. */
    private fun applySuggestion(app: Context, intent: Intent) {
        val id = intent.getStringExtra(EXTRA_ID) ?: return
        val notif = intent.getIntExtra(EXTRA_NOTIF, 0)
        val pending = goAsync()
        scope.launch {
            val msg = runCatching {
                val r = Api(app).post("/api/ai/apply", JSONObject().put("suggestion", id))
                val ok = r.optJSONArray("applied")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
                if (ok.isEmpty()) "Không áp dụng được đề xuất" else "Đã áp dụng: ${ok.joinToString(", ")}"
            }.getOrElse { "Lỗi: ${it.message}" }
            withContext(Dispatchers.Main) {
                Toast.makeText(app, msg, Toast.LENGTH_LONG).show()
                if (notif != 0) NotificationManagerCompat.from(app).cancel(notif)
            }
            pending.finish()
        }
    }

    companion object {
        const val AI_APPLY = "vn.zenix.p2sbridge.AI_APPLY"
        const val EXTRA_ID = "id"
        const val EXTRA_NOTIF = "notif"
        const val PAUSE = "vn.zenix.p2sbridge.PAUSE"
        const val RESUME = "vn.zenix.p2sbridge.RESUME"
        const val LIGHT_ON = "vn.zenix.p2sbridge.LIGHT_ON"
        const val LIGHT_OFF = "vn.zenix.p2sbridge.LIGHT_OFF"
        private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    }
}

/** Starts the monitor again after a reboot or an app update. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, "android.intent.action.QUICKBOOT_POWERON" -> Monitor.start(ctx)
        }
    }
}
