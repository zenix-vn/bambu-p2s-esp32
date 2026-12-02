package vn.zenix.p2sbridge.service

import android.app.NotificationChannel
import android.app.NotificationChannelGroup
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import vn.zenix.p2sbridge.MainActivity
import vn.zenix.p2sbridge.R
import vn.zenix.p2sbridge.data.PrinterStatus
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** One event from the server's notifier (same events as the Telegram messages). */
data class PrinterEvent(
    val id: Long, val at: Long, val event: String, val title: String, val text: String, val task: String, val photoAt: Long,
    val kind: String = "", val suggestion: String = "",   // AI events: paused | failure | suggest | warning, suggestion id
)

/**
 * Notification channels and builders. Channels are split by kind so each can be muted or made silent
 * from the system settings without any switch inside the app.
 */
object Notifs {
    const val CH_MONITOR = "monitor"     // the ongoing status / print progress (silent)
    const val CH_PRINT = "print"         // print started / done / failed / paused / resumed
    const val CH_ALERT = "alert"         // HMS warnings, connection lost, AMS humidity
    const val CH_FILES = "files"         // file copied to the printer

    const val ID_MONITOR = 1

    private const val ACCENT = 0xFF38BDF8.toInt()
    private val time = SimpleDateFormat("HH:mm", Locale("vi"))

    fun ensureChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannelGroup(NotificationChannelGroup("printer", "Máy in P2S"))
        fun ch(id: String, name: String, imp: Int, desc: String) = NotificationChannel(id, name, imp).apply {
            description = desc
            group = "printer"
            if (imp <= NotificationManager.IMPORTANCE_LOW) setShowBadge(false)
        }
        nm.createNotificationChannels(listOf(
            ch(CH_MONITOR, "Trạng thái & tiến độ in", NotificationManager.IMPORTANCE_LOW, "Thông báo cố định: tiến độ, thời gian còn lại, nút tạm dừng"),
            ch(CH_PRINT, "Sự kiện in", NotificationManager.IMPORTANCE_HIGH, "Bắt đầu in, in xong, in lỗi, tạm dừng"),
            ch(CH_ALERT, "Cảnh báo", NotificationManager.IMPORTANCE_HIGH, "Cảnh báo HMS, mất kết nối, AMS ẩm"),
            ch(CH_FILES, "Chép file", NotificationManager.IMPORTANCE_DEFAULT, "Chép file vào máy in xong hoặc lỗi"),
        ))
    }

    fun canPost(ctx: Context) = NotificationManagerCompat.from(ctx).areNotificationsEnabled()

    private fun openApp(ctx: Context): PendingIntent = PendingIntent.getActivity(
        ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun action(ctx: Context, act: String, code: Int): PendingIntent = PendingIntent.getBroadcast(
        ctx, code, Intent(ctx, ActionReceiver::class.java).setAction(act),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun fmtMin(m: Int): String = when {
        m <= 0 -> "—"
        m >= 60 -> "${m / 60}h${(m % 60).toString().padStart(2, '0')}m"
        else -> "${m}m"
    }

    private val HV_PHASE = mapOf(
        "finishing" to "Đang kết thúc bản in", "cooling" to "Đang chờ bàn nguội", "sweeping" to "Đang gạt vật ra",
        "done" to "Đã gạt vật xong", "next" to "Sắp in file kế tiếp",
    )

    /** What the ongoing notification shows: connection problems, print progress or an idle summary. */
    data class MonitorView(val conn: Boolean, val deviceOnline: Boolean, val status: PrinterStatus?)

    fun monitor(ctx: Context, v: MonitorView): android.app.Notification {
        val b = NotificationCompat.Builder(ctx, CH_MONITOR)
            .setSmallIcon(R.drawable.ic_stat_printer)
            .setColor(ACCENT)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openApp(ctx))
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        val p = v.status
        when {
            !v.conn -> b.setContentTitle("P2S Bridge").setContentText("Đang kết nối tới server…")
            !v.deviceOnline -> b.setContentTitle("ESP32 offline").setContentText("Server không nhận được tín hiệu từ ESP32")
            p == null -> b.setContentTitle("P2S Bridge").setContentText("Chưa có dữ liệu từ máy in")
            p.paused -> b.setContentTitle("Đang chép file vào máy in").setContentText("Trạng thái máy in tạm ngừng cập nhật")
            !p.online -> b.setContentTitle("Chưa kết nối máy in").setContentText("ESP32 online nhưng không thấy máy in")
            p.hv != null && p.hv.phase in HV_PHASE -> {
                val hv = p.hv
                b.setContentTitle(HV_PHASE[hv.phase]).setContentText(p.task.ifEmpty { "Tự gạt vật" })
                val left = hv.leftNow()
                if (left > 0) {
                    b.setShowWhen(true).setUsesChronometer(true).setChronometerCountDown(true).setWhen(System.currentTimeMillis() + left * 1000L)
                    if (hv.total > 0) b.setProgress(hv.total, hv.total - left, false)
                }
            }
            p.printing -> {
                val head = when (p.state) { "PAUSE" -> "Tạm dừng"; "PREPARE" -> "Đang chuẩn bị"; else -> "Đang in" }
                b.setContentTitle("$head ${p.pct}% · ${p.task.ifEmpty { "bản in" }}")
                val parts = mutableListOf<String>()
                if (p.remain > 0) parts += "Còn ${fmtMin(p.remain)} · xong lúc ${time.format(Date(System.currentTimeMillis() + p.remain * 60_000L))}"
                if (p.layers > 0) parts += "Lớp ${p.layer}/${p.layers}"
                val line = parts.joinToString(" · ")
                b.setContentText(line)
                b.setStyle(NotificationCompat.BigTextStyle().bigText(
                    line + "\nĐầu phun ${p.noz.toInt()}°/${p.nozT.toInt()} · Bàn ${p.bed.toInt()}°/${p.bedT.toInt()}" +
                        (if (p.problems.isNotEmpty()) "\n⚠ ${p.problems.first().module}: ${p.problems.first().vi.ifEmpty { p.problems.first().code }}" else ""),
                ))
                b.setProgress(100, p.pct, p.state == "PREPARE")
                b.setSubText(p.state.let { if (it == "PAUSE") "Tạm dừng" else "${p.pct}%" })
                if (p.state == "RUNNING") b.addAction(0, "Tạm dừng", action(ctx, ActionReceiver.PAUSE, 1))
                if (p.state == "PAUSE") b.addAction(0, "Tiếp tục", action(ctx, ActionReceiver.RESUME, 2))
                b.addAction(0, "Đèn", action(ctx, if (p.light) ActionReceiver.LIGHT_OFF else ActionReceiver.LIGHT_ON, 3))
                // Android 16 "Live Updates": ask the system to promote the progress chip to the status bar
                b.extras.putBoolean("android.requestPromotedOngoing", true)
                b.extras.putString("android.shortCriticalText", "${p.pct}%")
            }
            else -> {
                val st = when (p.state) { "FINISH" -> "In xong"; "FAILED" -> "Lỗi / đã dừng"; else -> "Sẵn sàng" }
                b.setContentTitle(st + if (p.state == "FINISH" && p.task.isNotEmpty()) " · ${p.task}" else "")
                b.setContentText("Đầu phun ${p.noz.toInt()}° · Bàn ${p.bed.toInt()}° · Buồng ${p.cham.toInt()}°")
            }
        }
        return b.build()
    }

    private fun channelFor(event: String) = when (event) {
        "start", "finish", "failed", "pause", "resume" -> CH_PRINT
        "upload" -> CH_FILES
        else -> CH_ALERT
    }

    private fun colorFor(event: String) = when (event) {
        "finish" -> 0xFF22C55E.toInt()
        "failed", "offline" -> 0xFFEF4444.toInt()
        "pause", "hms", "humidity" -> 0xFFEAB308.toInt()
        "ai" -> 0xFFF97316.toInt()
        else -> ACCENT
    }

    fun eventId(ev: PrinterEvent) = 1000 + (ev.id % 1_000_000).toInt()

    fun postEvent(ctx: Context, ev: PrinterEvent, photo: Bitmap?, silent: Boolean) {
        if (!canPost(ctx)) return
        val b = NotificationCompat.Builder(ctx, channelFor(ev.event))
            .setSmallIcon(R.drawable.ic_stat_printer)
            .setColor(colorFor(ev.event))
            .setContentTitle(ev.title)
            .setContentText(ev.text.lineSequence().firstOrNull().orEmpty())
            .setStyle(NotificationCompat.BigTextStyle().bigText(ev.text))
            .setWhen(ev.at)
            .setShowWhen(true)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setSilent(silent)
            .setCategory(if (channelFor(ev.event) == CH_ALERT) NotificationCompat.CATEGORY_ERROR else NotificationCompat.CATEGORY_STATUS)
            .setContentIntent(openApp(ctx))
            .setGroup("events")
        if (photo != null) b.setLargeIcon(photo).setStyle(NotificationCompat.BigPictureStyle().bigPicture(photo).bigLargeIcon(null as Bitmap?).setSummaryText(ev.text.lineSequence().drop(1).firstOrNull() ?: ev.text))
        if (ev.event == "pause" || ev.kind == "paused") b.addAction(0, "Tiếp tục in", action(ctx, ActionReceiver.RESUME, 4))
        if (ev.kind == "suggest" && ev.suggestion.isNotEmpty()) b.addAction(0, "Áp dụng đề xuất", PendingIntent.getBroadcast(
            ctx, 5000 + (ev.id % 10_000).toInt(),
            Intent(ctx, ActionReceiver::class.java).setAction(ActionReceiver.AI_APPLY)
                .putExtra(ActionReceiver.EXTRA_ID, ev.suggestion).putExtra(ActionReceiver.EXTRA_NOTIF, eventId(ev)),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        ))
        runCatching { NotificationManagerCompat.from(ctx).notify(eventId(ev), b.build()) }
    }

    fun isActive(ctx: Context, id: Int): Boolean =
        ctx.getSystemService(NotificationManager::class.java).activeNotifications.any { it.id == id }

    fun hasPostPermission(ctx: Context) = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED
}
