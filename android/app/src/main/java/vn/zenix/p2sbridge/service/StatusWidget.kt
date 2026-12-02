package vn.zenix.p2sbridge.service

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews
import org.json.JSONObject
import vn.zenix.p2sbridge.MainActivity
import vn.zenix.p2sbridge.R
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Home-screen widget: state, print progress, time left / finish time, temperatures, pause / resume and light.
 * Fed by [MonitorService]; the last state is kept in preferences so the widget still shows something after
 * the app process was killed (with the time it was last updated).
 */
class StatusWidget : AppWidgetProvider() {
    override fun onUpdate(ctx: Context, mgr: AppWidgetManager, ids: IntArray) = render(ctx, load(ctx), mgr, ids)

    /** What the widget shows, kept as plain strings so it can be stored. */
    data class Model(
        val title: String, val pct: String, val task: String, val line1: String, val line2: String,
        val progress: Int, val showProgress: Boolean, val dot: Int,
        val main: String, val mainAction: String, val light: Boolean?, val at: Long,
    ) {
        fun json() = JSONObject().put("title", title).put("pct", pct).put("task", task).put("line1", line1).put("line2", line2)
            .put("progress", progress).put("showProgress", showProgress).put("dot", dot).put("main", main)
            .put("mainAction", mainAction).put("light", light ?: JSONObject.NULL).put("at", at)
    }

    companion object {
        private const val GREEN = 0xFF22C55E.toInt()
        private const val BLUE = 0xFF38BDF8.toInt()
        private const val YELLOW = 0xFFEAB308.toInt()
        private const val RED = 0xFFEF4444.toInt()
        private const val GREY = 0xFF8A94A6.toInt()
        private val hm = SimpleDateFormat("HH:mm", Locale("vi"))

        fun model(v: Notifs.MonitorView): Model {
            val p = v.status
            val now = System.currentTimeMillis()
            fun simple(title: String, line: String, dot: Int) = Model(title, "", "", line, "", 0, false, dot, "", "", null, now)
            return when {
                !v.conn -> simple("P2S Bridge", "Đang kết nối tới server…", GREY)
                !v.deviceOnline -> simple("ESP32 offline", "Không nhận được tín hiệu từ ESP32", RED)
                p == null -> simple("P2S Bridge", "Chưa có dữ liệu từ máy in", GREY)
                p.paused -> simple("Đang chép file", "Trạng thái máy in tạm ngừng cập nhật", BLUE)
                !p.online -> simple("Chưa kết nối máy in", "ESP32 online nhưng không thấy máy in", RED)
                else -> {
                    val temps = "Đầu phun ${p.noz.toInt()}° · Bàn ${p.bed.toInt()}° · Buồng ${p.cham.toInt()}°"
                    val hv = p.hv
                    if (hv != null && hv.phase in setOf("finishing", "cooling", "sweeping", "next")) {
                        val left = hv.leftNow()
                        val title = mapOf("finishing" to "Đang kết thúc", "cooling" to "Chờ bàn nguội", "sweeping" to "Đang gạt vật", "next" to "Sắp in tiếp")[hv.phase]!!
                        Model(title, "", p.task, if (left > 0) "Xong khoảng ${hm.format(Date(now + left * 1000L))}" else "", temps,
                            if (hv.total > 0) 100 * (hv.total - left) / hv.total else 0, hv.total > 0, YELLOW, "", "", p.light, now)
                    } else if (p.printing) {
                        val pause = p.state == "PAUSE"
                        val title = when (p.state) { "PAUSE" -> "Tạm dừng"; "PREPARE" -> "Đang chuẩn bị"; else -> "Đang in" }
                        val parts = mutableListOf<String>()
                        if (p.remain > 0) parts += "Còn ${Notifs.fmtMin(p.remain)} · xong ${hm.format(Date(now + p.remain * 60_000L))}"
                        if (p.layers > 0) parts += "Lớp ${p.layer}/${p.layers}"
                        Model(title, "${p.pct}%", p.task, parts.joinToString(" · "), temps, p.pct, true, if (pause) YELLOW else BLUE,
                            if (pause) "▶  Tiếp tục" else if (p.state == "RUNNING") "❚❚  Tạm dừng" else "",
                            if (pause) ActionReceiver.RESUME else if (p.state == "RUNNING") ActionReceiver.PAUSE else "", p.light, now)
                    } else {
                        val (t, dot) = when (p.state) { "FINISH" -> "In xong" to GREEN; "FAILED" -> "Lỗi / đã dừng" to RED; else -> "Sẵn sàng" to GREEN }
                        Model(t, "", if (p.state == "FINISH") p.task else "", temps,
                            if (p.problems.isNotEmpty()) "⚠ ${p.problems.size} cảnh báo HMS" else "", 0, false, dot, "", "", p.light, now)
                    }
                }
            }
        }

        private fun prefs(ctx: Context) = ctx.getSharedPreferences("p2s_widget", Context.MODE_PRIVATE)

        private fun load(ctx: Context): Model? = runCatching {
            val o = JSONObject(prefs(ctx).getString("m", null) ?: return null)
            Model(o.optString("title"), o.optString("pct"), o.optString("task"), o.optString("line1"), o.optString("line2"),
                o.optInt("progress"), o.optBoolean("showProgress"), o.optInt("dot"), o.optString("main"), o.optString("mainAction"),
                if (o.isNull("light")) null else o.optBoolean("light"), o.optLong("at"))
        }.getOrNull()

        private var lastJson = ""

        /** called by the monitor on every visible change */
        fun update(ctx: Context, v: Notifs.MonitorView) {
            val mgr = AppWidgetManager.getInstance(ctx)
            val ids = mgr.getAppWidgetIds(ComponentName(ctx, StatusWidget::class.java))
            val m = model(v)
            val js = m.copy(at = 0).json().toString()
            if (js == lastJson) return
            lastJson = js
            prefs(ctx).edit().putString("m", m.json().toString()).apply()
            if (ids.isNotEmpty()) render(ctx, m, mgr, ids)
        }

        private fun pi(ctx: Context, action: String, code: Int) = PendingIntent.getBroadcast(
            ctx, 100 + code, Intent(ctx, ActionReceiver::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

        private fun render(ctx: Context, m0: Model?, mgr: AppWidgetManager, ids: IntArray) {
            val stale = m0 != null && !MonitorService.running
            val m = m0 ?: Model("P2S Bridge", "", "", "Mở app để đăng nhập", "", 0, false, GREY, "", "", null, 0)
            val rv = RemoteViews(ctx.packageName, R.layout.widget_status)
            rv.setTextViewText(R.id.w_title, m.title)
            rv.setTextViewText(R.id.w_pct, m.pct)
            rv.setTextViewText(R.id.w_task, m.task)
            rv.setViewVisibility(R.id.w_task, if (m.task.isEmpty()) View.GONE else View.VISIBLE)
            rv.setTextViewText(R.id.w_line1, m.line1)
            // when the monitor is not running the data may be old: say when it was last updated
            val line2 = if (stale) "Cập nhật lúc ${hm.format(Date(m.at))} · chạm để mở" else m.line2
            rv.setTextViewText(R.id.w_line2, line2)
            rv.setViewVisibility(R.id.w_line2, if (line2.isEmpty()) View.GONE else View.VISIBLE)
            rv.setViewVisibility(R.id.w_progress, if (m.showProgress) View.VISIBLE else View.GONE)
            rv.setProgressBar(R.id.w_progress, 100, m.progress, false)
            rv.setInt(R.id.w_dot, "setColorFilter", if (stale) GREY else m.dot)

            val showMain = m.main.isNotEmpty() && !stale
            val showLight = m.light != null && !stale
            rv.setViewVisibility(R.id.w_actions, if (showMain || showLight) View.VISIBLE else View.GONE)
            rv.setViewVisibility(R.id.w_btn_main, if (showMain) View.VISIBLE else View.GONE)
            rv.setTextViewText(R.id.w_btn_main, m.main)
            if (showMain) rv.setOnClickPendingIntent(R.id.w_btn_main, pi(ctx, m.mainAction, 1))
            rv.setViewVisibility(R.id.w_btn_light, if (showLight) View.VISIBLE else View.GONE)
            rv.setTextViewText(R.id.w_btn_light, if (m.light == true) "💡  Tắt đèn" else "💡  Bật đèn")
            if (showLight) rv.setOnClickPendingIntent(R.id.w_btn_light, pi(ctx, if (m.light == true) ActionReceiver.LIGHT_OFF else ActionReceiver.LIGHT_ON, 2))

            rv.setOnClickPendingIntent(R.id.w_root, PendingIntent.getActivity(ctx, 0,
                Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE))
            mgr.updateAppWidget(ids, rv)
        }

        /** re-render with the stored state (e.g. when the monitor stops, to mark the data as old) */
        fun refreshStored(ctx: Context) {
            val mgr = AppWidgetManager.getInstance(ctx)
            val ids = mgr.getAppWidgetIds(ComponentName(ctx, StatusWidget::class.java))
            if (ids.isNotEmpty()) render(ctx, load(ctx), mgr, ids)
        }
    }
}
