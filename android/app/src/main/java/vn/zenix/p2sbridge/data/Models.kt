package vn.zenix.p2sbridge.data

import org.json.JSONArray
import org.json.JSONObject

data class Tray(
    val present: Boolean, val type: String, val color: String, val remain: Int, val idx: Int, val label: String,
    val infoIdx: String = "", val tmin: Int = 0, val tmax: Int = 0,   // Bambu filament id, nozzle temperature range
)
data class Ams(
    val humidity: Int, val humidityPct: Int, val temp: Double, val trays: List<Tray>,
    val dryMin: Int = 0, val dryTemp: Int = 0, val dryHours: Int = 0, val dryFil: String = "",   // AMS 2 Pro drying (minutes left)
)

/** A filament preset an AMS tray can be set to (from the Bambu profiles on the server). */
data class Material(val name: String, val id: String, val type: String, val vendor: String, val tmin: Int, val tmax: Int)
data class Problem(val module: String, val vi: String, val en: String, val code: String)

/** Harvest (automatic part removal) progress from the server. `left` is seconds at [receivedAt]. */
data class Harvest(
    val phase: String,          // finishing | cooling | sweeping | done | next
    val left: Int = 0,
    val total: Int = 0,
    val coolMin: Int = 0,
    val next: String = "",
    val receivedAt: Long = System.currentTimeMillis(),
) {
    fun leftNow(now: Long = System.currentTimeMillis()): Int = maxOf(0, left - ((now - receivedAt) / 1000).toInt())
}

data class PrinterStatus(
    val online: Boolean = false,
    val paused: Boolean = false,
    val have: Boolean = false,
    val state: String = "",
    val pct: Int = 0,
    val remain: Int = 0,
    val layer: Int = 0,
    val layers: Int = 0,
    val noz: Double = 0.0,
    val nozT: Double = 0.0,
    val bed: Double = 0.0,
    val bedT: Double = 0.0,
    val cham: Double = 0.0,
    val speed: Int = 0,
    val fans: List<Int> = emptyList(),
    val err: Long = 0,
    val hms: Int = 0,
    val wifi: Int = 0,
    val light: Boolean = false,
    val sd: Boolean = false,
    val trayNow: Int = 255,
    val nozzle: Double = 0.0,
    val task: String = "",
    val file: String = "",
    val ams: List<Ams> = emptyList(),
    val problems: List<Problem> = emptyList(),
    val heap: Int = 0,
    val rssi: Int = 0,
    val hv: Harvest? = null,
) {
    val trays: List<Tray> get() = ams.flatMap { it.trays }
    val printing: Boolean get() = state == "RUNNING" || state == "PAUSE" || state == "PREPARE"
}

data class Device(val online: Boolean = false, val fw: String = "", val ip: String = "", val connectedAt: Long = 0)
data class Job(
    val id: String, val type: String, val title: String, val status: String, val phase: String, val err: String,
    val done: Long, val size: Long, val speed: Long, val updatedAt: Long, val resultFileId: String = "",
)
data class Filament(val id: Int, val type: String, val color: String, val usedG: Double)
data class Plate(val index: Int, val sliced: Boolean, val prediction: Int, val weight: Double, val filaments: List<Filament>)
data class ServerFile(
    val id: String, val name: String, val size: Long, val uploadedAt: Long,
    val plates: List<Plate>, val thumbs: List<Int>, val parseError: String, val kind: String = "",
) {
    /** a raw model (STL/OBJ/STEP) or a project without G-code: must be sliced first */
    val needsSlice: Boolean get() = kind == "model" || (plates.isNotEmpty() && plates.none { it.sliced })
}
data class SlicerProfiles(val processes: List<String>, val filaments: List<String>)
data class PrinterFile(val name: String, val size: Long, val date: String, val dir: Boolean)
data class QueueItem(val id: String, val source: String, val fileId: String, val path: String, val name: String, val plate: Int, val harvestOk: Boolean?, val harvestReason: String)
/** plates / thumbnails of a .3mf stored on the printer (read by the server through the ESP32) */
data class PrinterMeta(val plates: List<Plate>, val thumbs: List<Int>, val v: String)
data class QueueState(val items: List<QueueItem> = emptyList(), val waitingClear: Boolean = false, val paused: Boolean = false, val autoAt: Long = 0)
data class Snapshot(val at: Long, val size: Long)
data class LogLine(val at: Long, val level: String, val text: String)

data class Stat(val prints: Int, val ok: Int, val failed: Int, val successRate: Int, val hours: Double, val grams: Int, val cost: Long)
data class MonthStat(val label: String, val stat: Stat)
data class HistoryItem(
    val id: String, val task: String, val plate: Int, val result: String, val pct: Int, val minutes: Int,
    val usedG: Double, val endAt: Long, val startAt: Long, val fileId: String?, val hasThumb: Boolean,
)
data class History(val items: List<HistoryItem>, val month: Stat, val all: Stat, val months: List<MonthStat>, val current: HistoryItem?)

// ------------------------------------------------------------------ parsing helpers
private fun JSONObject.str(k: String) = if (isNull(k)) "" else optString(k, "")
private inline fun <T> JSONArray?.list(f: (JSONObject) -> T): List<T> =
    if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it)?.let(f) }

object Parse {
    fun status(o: JSONObject?): PrinterStatus? {
        if (o == null) return null
        val ams = o.optJSONArray("ams").list { a -> a }.mapIndexed { ai, a ->
            Ams(
                a.optInt("h"), a.optInt("hr"), a.optDouble("tp", 0.0),
                a.optJSONArray("tr").list { it }.mapIndexed { ti, t ->
                    Tray(t.optInt("p") == 1, t.str("t"), t.str("c"), t.optInt("r", -1), ai * 4 + ti, "A${ai + 1}-${ti + 1}",
                        t.str("ix"), t.optInt("n0"), t.optInt("n1"))
                },
                a.optInt("dt"), a.optInt("dT"), a.optInt("dh"), a.str("df"),
            )
        }
        val fans = o.optJSONArray("fan")?.let { arr -> (0 until arr.length()).map { arr.optInt(it) } } ?: emptyList()
        return PrinterStatus(
            online = o.optInt("online") == 1 || o.optBoolean("online"),
            paused = o.optInt("paused") == 1,
            have = o.optInt("have") == 1,
            state = o.str("state"),
            pct = o.optInt("pct"), remain = o.optInt("remain"), layer = o.optInt("layer"), layers = o.optInt("layers"),
            noz = o.optDouble("noz", 0.0), nozT = o.optDouble("nozT", 0.0), bed = o.optDouble("bed", 0.0), bedT = o.optDouble("bedT", 0.0),
            cham = o.optDouble("cham", 0.0), speed = o.optInt("spd"), fans = fans, err = o.optLong("err"), hms = o.optInt("hms"),
            wifi = o.optInt("wifi"), light = o.optInt("light") == 1, sd = o.optInt("sd") == 1, trayNow = o.optInt("trayNow", 255),
            nozzle = o.optDouble("nd", 0.0), task = o.str("task"), file = o.str("file"), ams = ams,
            problems = o.optJSONArray("problems").list { Problem(it.str("module"), it.str("vi"), it.str("en"), it.str("code")) },
            heap = o.optInt("heap"), rssi = o.optInt("rssi"),
            hv = o.optJSONObject("hv")?.let { Harvest(it.str("phase"), it.optInt("left"), it.optInt("total"), it.optInt("coolMin"), it.str("next")) },
        )
    }

    fun device(o: JSONObject?): Device {
        if (o == null) return Device()
        val h = o.optJSONObject("hello")
        return Device(o.optBoolean("online"), h?.str("fw") ?: "", h?.str("ip") ?: "", o.optLong("connectedAt"))
    }

    fun job(o: JSONObject): Job {
        val pr = o.optJSONObject("progress")
        return Job(
            o.str("id"), o.str("type"), o.str("title"), o.str("status"), o.str("phase"), o.str("err"),
            pr?.optLong("done") ?: 0, pr?.optLong("size") ?: 0, pr?.optLong("speed") ?: 0, o.optLong("updatedAt"), o.str("resultFileId"),
        )
    }

    fun serverFile(o: JSONObject) = ServerFile(
        o.str("id"), o.str("name"), o.optLong("size"), o.optLong("uploadedAt"),
        o.optJSONArray("plates").list { p ->
            Plate(
                p.optInt("index"), p.optBoolean("sliced"), p.optInt("prediction"), p.optDouble("weight", 0.0),
                p.optJSONArray("filaments").list { Filament(it.optInt("id"), it.str("type"), it.str("color"), it.optDouble("used_g", 0.0)) },
            )
        },
        o.optJSONArray("thumbs")?.let { a -> (0 until a.length()).map { a.optInt(it) } } ?: emptyList(),
        o.str("parseError"), o.str("kind"),
    )

    fun printerFiles(a: JSONArray?) = a.list { PrinterFile(it.str("n"), it.optLong("s"), it.str("m"), it.optInt("d") == 1) }

    fun queue(o: JSONObject?): QueueState {
        if (o == null) return QueueState()
        return QueueState(
            o.optJSONArray("items").list {
                val h = it.optJSONObject("harvest")
                QueueItem(it.str("id"), it.str("source").ifEmpty { "server" }, it.str("fileId"), it.str("path"), it.str("name"), it.optInt("plate", 1), h?.takeUnless { x -> x.optBoolean("pending") }?.optBoolean("ok"), h?.str("reason") ?: "")
            },
            o.optBoolean("waitingClear"), o.optBoolean("paused"), o.optLong("autoAt"),
        )
    }

    fun plates(a: JSONArray?) = a.list { p ->
        Plate(p.optInt("index"), p.optBoolean("sliced"), p.optInt("prediction"), p.optDouble("weight", 0.0),
            p.optJSONArray("filaments").list { Filament(it.optInt("id"), it.str("type"), it.str("color"), it.optDouble("used_g", 0.0)) })
    }

    fun pmeta(o: JSONObject?): PrinterMeta? = o?.let {
        PrinterMeta(plates(it.optJSONArray("plates")), it.optJSONArray("thumbs")?.let { a -> (0 until a.length()).map { i -> a.optInt(i) } } ?: emptyList(), it.str("v"))
    }

    fun snapshot(o: JSONObject?) = o?.let { Snapshot(it.optLong("at"), it.optLong("size")) }
    fun log(o: JSONObject) = LogLine(o.optLong("at"), o.str("level"), o.str("text"))

    private fun stat(o: JSONObject?) = Stat(
        o?.optInt("prints") ?: 0, o?.optInt("ok") ?: 0, o?.optInt("failed") ?: 0, o?.optInt("successRate") ?: 0,
        o?.optDouble("hours", 0.0) ?: 0.0, o?.optInt("grams") ?: 0, o?.optLong("cost") ?: 0,
    )

    private fun hist(o: JSONObject) = HistoryItem(
        o.str("id"), o.str("task"), o.optInt("plate", 1), o.str("result"), o.optInt("pct"), o.optInt("minutes"),
        o.optDouble("usedG", 0.0), o.optLong("endAt"), o.optLong("startAt"),
        if (o.isNull("fileId")) null else o.str("fileId").ifEmpty { null }, o.optBoolean("hasThumb"),
    )

    fun history(o: JSONObject): History {
        val st = o.optJSONObject("stats")
        return History(
            o.optJSONArray("items").list { hist(it) },
            stat(st?.optJSONObject("month")), stat(st?.optJSONObject("all")),
            st?.optJSONArray("months").list { MonthStat(it.str("label"), stat(it)) },
            st?.optJSONObject("current")?.let { hist(it) },
        )
    }
}
