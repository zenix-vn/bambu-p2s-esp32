package vn.zenix.p2sbridge.ui

import android.app.Application
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import coil.ImageLoader
import kotlinx.coroutines.Job as CJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import vn.zenix.p2sbridge.data.*

data class PrintOptions(
    val useAms: Boolean = true,
    val mapping: List<Int> = emptyList(),
    val bedLeveling: Boolean = true,
    val timelapse: Boolean = false,
    val flowCali: Boolean = false,
    val vibrationCali: Boolean = false,
    val harvest: Boolean = false,       // remove the part when the print is done (sweep to the left gap)
) {
    fun json(): JSONObject = JSONObject()
        .put("useAms", useAms).put("amsMapping", JSONArray(mapping))
        .put("bedLeveling", bedLeveling).put("timelapse", timelapse)
        .put("flowCali", flowCali).put("vibrationCali", vibrationCali).put("harvest", harvest)
}

data class UiState(
    val loggedIn: Boolean = false,
    val live: Boolean = false,
    val device: Device = Device(),
    val status: PrinterStatus? = null,
    val jobs: List<Job> = emptyList(),
    val files: List<ServerFile> = emptyList(),
    val printerFiles: Map<String, List<PrinterFile>> = emptyMap(),
    val loadingFiles: Boolean = false,
    val queue: QueueState = QueueState(),
    val snapshot: Snapshot? = null,
    val snapBusy: Boolean = false,
    val logs: List<LogLine> = emptyList(),
    val upload: Float? = null,
    val uploadName: String = "",
    val history: History? = null,
    val pmeta: Map<String, PrinterMeta> = emptyMap(),
    val bedLevelingDefault: Boolean = true,
    /** part removal can be chosen when printing (checklist confirmed + dry run done, on the web app) */
    val harvestReady: Boolean = false,
    /** settings.harvest from the server (checklist, dry run, sweep parameters) */
    val harvestCfg: JSONObject? = null,
    /** AI watching / suggestions (OpenRouter on the server) */
    val ai: AiState? = null,
)

/** Can plate N of a server file be swept (material, size, position)? */
data class HarvestCheck(val ready: Boolean, val ok: Boolean, val builtIn: Boolean, val reason: String, val materials: List<String>)

/** Materials that come off a cooled PEI plate (same rule as the server): PLA, ABS, ASA and their variants. */
val HARVEST_MATERIALS = listOf("PLA", "ABS", "ASA")
fun harvestMaterialOk(type: String) = type.uppercase().trim().split('-', ' ', '_').first() in HARVEST_MATERIALS

class AppViewModel(app: Application) : AndroidViewModel(app) {
    val api = Api(app)
    val images: ImageLoader = ImageLoader.Builder(app).okHttpClient(api.client).crossfade(true).build()

    private val _ui = MutableStateFlow(UiState(loggedIn = api.loggedIn))
    val ui = _ui.asStateFlow()
    private val _msg = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val messages = _msg.asSharedFlow()
    /** a file that should open the print sheet (after upload or share-intent) */
    val openFile = MutableStateFlow<ServerFile?>(null)

    private var ws: WebSocket? = null
    private var wsWanted = false
    private var reconnect: CJob? = null

    fun toast(m: String) { _msg.tryEmit(m) }

    private fun launchSafe(block: suspend () -> Unit) = viewModelScope.launch {
        try { block() } catch (e: Exception) {
            if (e is ApiException && e.code == 401) { stopLive(); _ui.update { it.copy(loggedIn = false) } }
            toast(e.message ?: "Lỗi kết nối")
        }
    }

    // ------------------------------------------------------------ session
    fun login(server: String, password: String, onDone: () -> Unit = {}) = launchSafe {
        api.login(server, password)
        _ui.update { it.copy(loggedIn = true) }
        startLive()
        onDone()
    }

    fun logout() = launchSafe {
        runCatching { api.get("/api/logout") }
        api.logoutLocal()
        stopLive()
        _ui.value = UiState(loggedIn = false)
    }

    // ------------------------------------------------------------ live updates
    fun startLive() {
        if (!api.loggedIn) return
        wsWanted = true
        if (ws != null) return
        ws = api.openLive(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { _ui.update { it.copy(live = true) } }
            override fun onMessage(webSocket: WebSocket, text: String) { runCatching { handle(JSONObject(text)) } }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = dropped(webSocket, null)
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = dropped(webSocket, response)
        })
    }

    private fun dropped(s: WebSocket, r: Response?) {
        if (ws === s) ws = null
        _ui.update { it.copy(live = false) }
        if (r?.code == 401) { api.logoutLocal(); _ui.update { it.copy(loggedIn = false) }; return }
        if (wsWanted && reconnect?.isActive != true) reconnect = viewModelScope.launch { delay(3000); startLive() }
    }

    fun stopLive() {
        wsWanted = false
        reconnect?.cancel()
        ws?.close(1000, null)
        ws = null
        _ui.update { it.copy(live = false) }
    }

    private fun handle(m: JSONObject) {
        when (m.optString("t")) {
            "snapshot" -> _ui.update { s ->
                val pf = m.optJSONObject("printerFiles")
                val map = mutableMapOf<String, List<PrinterFile>>()
                pf?.keys()?.forEach { k -> map[k] = Parse.printerFiles(pf.optJSONObject(k)?.optJSONArray("items")) }
                s.copy(
                    device = Parse.device(m.optJSONObject("device")),
                    status = Parse.status(m.optJSONObject("status")),
                    jobs = jobs(m.optJSONArray("jobs")),
                    files = files(m.optJSONArray("files")),
                    printerFiles = map,
                    queue = Parse.queue(m.optJSONObject("queue")),
                    snapshot = Parse.snapshot(m.optJSONObject("snapshot")),
                    logs = (0 until (m.optJSONArray("log")?.length() ?: 0)).map { Parse.log(m.getJSONArray("log").getJSONObject(it)) },
                    bedLevelingDefault = m.optJSONObject("settings")?.optBoolean("defaultBedLeveling", true) ?: true,
                    harvestReady = harvestReady(m.optJSONObject("settings")),
                    ai = Ai.state(m.optJSONObject("ai")) ?: s.ai,
                    harvestCfg = m.optJSONObject("settings")?.optJSONObject("harvest"),
                    pmeta = m.optJSONObject("pmeta")?.let { o -> o.keys().asSequence().mapNotNull { k -> Parse.pmeta(o.optJSONObject(k))?.let { k to it } }.toMap() } ?: emptyMap(),
                )
            }
            "status" -> _ui.update { it.copy(status = Parse.status(m.optJSONObject("status"))) }
            "ai" -> _ui.update { it.copy(ai = Ai.state(m.optJSONObject("ai"))) }
            "settings" -> _ui.update { it.copy(harvestReady = harvestReady(m.optJSONObject("settings")), harvestCfg = m.optJSONObject("settings")?.optJSONObject("harvest")) }
            "device" -> _ui.update { it.copy(device = Parse.device(m.optJSONObject("device"))) }
            "job" -> {
                val j = Parse.job(m.getJSONObject("job"))
                _ui.update { s -> s.copy(jobs = listOf(j) + s.jobs.filter { it.id != j.id }) }
                if (j.status == "done" && j.phase.isNotEmpty()) toast("${j.title}: ${j.phase}")
                // sliced on the server: open the new file right away
                if (j.type == "slice" && j.status == "done" && j.resultFileId.isNotEmpty()) viewModelScope.launch {
                    repeat(10) { _ui.value.files.find { it.id == j.resultFileId }?.let { openFile.value = it; return@launch }; delay(300) }
                }
                if (j.status == "error") toast("${j.title} lỗi: ${j.err}")
            }
            "log" -> _ui.update { s -> s.copy(logs = (s.logs + Parse.log(m.getJSONObject("line"))).takeLast(200)) }
            "files" -> _ui.update { s -> s.copy(printerFiles = s.printerFiles + (m.optString("path") to Parse.printerFiles(m.optJSONArray("items")))) }
            "files_server" -> _ui.update { it.copy(files = files(m.optJSONArray("files"))) }
            "queue" -> _ui.update { it.copy(queue = Parse.queue(m.optJSONObject("queue"))) }
            "camera" -> _ui.update { it.copy(snapshot = Parse.snapshot(m.optJSONObject("snapshot"))) }
            "history_changed" -> if (_ui.value.history != null) loadHistory()
            "pmeta" -> {
                val path = m.optString("path")
                val pm = Parse.pmeta(m.optJSONObject("meta"))
                _ui.update { s -> s.copy(pmeta = if (pm != null) s.pmeta + (path to pm) else s.pmeta - path) }
            }
        }
    }

    private fun jobs(a: JSONArray?) = (0 until (a?.length() ?: 0)).map { Parse.job(a!!.getJSONObject(it)) }
    private fun files(a: JSONArray?) = (0 until (a?.length() ?: 0)).map { Parse.serverFile(a!!.getJSONObject(it)) }

    // ------------------------------------------------------------ printer control
    private var materialsCache: List<Material>? = null
    /** filament presets for AMS trays (Bambu profiles for the P2S, from the server) */
    suspend fun materials(): List<Material> = materialsCache ?: api.get("/api/ams/materials").optJSONArray("materials").let { a ->
        (0 until (a?.length() ?: 0)).map { i -> a!!.getJSONObject(i) }.map {
            Material(it.optString("name"), it.optString("id"), it.optString("type"), it.optString("vendor"), it.optInt("tmin"), it.optInt("tmax"))
        }
    }.also { materialsCache = it }

    fun command(action: String, done: String? = null, extra: JSONObject.() -> Unit = {}) = launchSafe {
        api.cmd(action, extra)
        done?.let { toast(it) }
    }

    fun snapshot() {
        if (_ui.value.snapBusy) return
        _ui.update { it.copy(snapBusy = true) }
        launchSafe {
            try {
                val j = api.post("/api/snapshot")
                _ui.update { it.copy(snapshot = Snapshot(j.optLong("at"), j.optLong("size"))) }
            } finally { _ui.update { it.copy(snapBusy = false) } }
        }
    }

    // ------------------------------------------------------------ files & printing
    fun upload(uri: Uri) {
        if (_ui.value.upload != null) return toast("Đang tải một file khác")
        val name = api.fileInfo(uri).first
        if (!Regex("\\.(3mf|stl|obj|step|stp)$", RegexOption.IGNORE_CASE).containsMatchIn(name)) return toast("Hỗ trợ file .3mf, .stl, .obj, .step")
        _ui.update { it.copy(upload = 0f, uploadName = name) }
        launchSafe {
            try {
                val f = api.upload(uri) { p -> _ui.update { it.copy(upload = p) } }
                _ui.update { s -> s.copy(files = listOf(f) + s.files.filter { it.id != f.id }) }
                openFile.value = f
            } finally { _ui.update { it.copy(upload = null) } }
        }
    }

    fun sendFile(f: ServerFile, print: Boolean, plate: Int, o: PrintOptions) = launchSafe {
        api.post("/api/files/${f.id}/send", JSONObject().put("print", print).put("plate", plate).put("options", o.json()))
        toast(if (print) "Đang chép vào máy in, sẽ tự in khi xong…" else "Đang chép vào máy in…")
    }

    fun addToQueue(f: ServerFile, plate: Int, o: PrintOptions) = launchSafe {
        val q = api.post("/api/queue", JSONObject().put("fileId", f.id).put("plate", plate).put("options", o.json()))
        _ui.update { it.copy(queue = Parse.queue(q)) }
        toast("Đã thêm vào hàng đợi")
    }

    suspend fun slicerProfiles(nozzle: String): SlicerProfiles {
        val j = api.get("/api/slicer/profiles?nozzle=" + Uri.encode(nozzle))
        fun list(k: String) = j.optJSONArray(k)?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
        return SlicerProfiles(list("processes"), list("filaments"))
    }

    fun slice(f: ServerFile, nozzle: String, process: String, filament: String, support: Boolean, project: Boolean, harvest: Boolean = false) = launchSafe {
        api.post("/api/files/${f.id}/slice", JSONObject().put("nozzle", nozzle).put("process", process).put("filament", filament)
            .put("support", support).put("project", project).put("harvest", harvest))
        toast(if (harvest) "Đang slice trên server, xong sẽ tự tạo bản có gạt vật…" else "Đang slice trên server…")
    }

    // ------------------------------------------------------------ part removal (harvest)
    suspend fun harvestCheck(f: ServerFile, plate: Int): HarvestCheck {
        val j = api.get("/api/files/${f.id}/harvest?plate=$plate")
        val mats = j.optJSONArray("materials")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
        return HarvestCheck(j.optBoolean("ready"), j.optBoolean("ok"), j.optBoolean("builtIn"), j.optString("reason"), mats)
    }

    /** write <name>_harvest.gcode.3mf on the server and open it */
    fun makeHarvestFile(f: ServerFile, plate: Int) = launchSafe {
        val nf = Parse.serverFile(api.post("/api/files/${f.id}/harvest", JSONObject().put("plate", plate)))
        _ui.update { s -> s.copy(files = listOf(nf) + s.files.filter { it.id != nf.id }) }
        toast("Đã tạo ${nf.name}")
        openFile.value = nf
    }

    private fun harvestUpdate(j: JSONObject) = j.optJSONObject("cfg")?.let { c -> _ui.update { it.copy(harvestCfg = c, harvestReady = j.optBoolean("ready")) } }

    fun saveHarvest(done: String? = null, body: JSONObject.() -> Unit) = launchSafe {
        harvestUpdate(api.post("/api/harvest", JSONObject().apply(body)))
        done?.let { toast(it) }
    }

    fun harvestDryRun() = launchSafe {
        val j = api.post("/api/harvest/dryrun", JSONObject().put("confirm", true))
        toast("Đang chạy thử trên không (${j.optInt("lines")} lệnh). Theo dõi đầu in qua camera hoặc tại máy.")
    }

    fun harvestDryRunOk() = launchSafe { harvestUpdate(api.post("/api/harvest/dryrun-ok")); toast("Đã xác nhận, có thể dùng tự gạt vật") }

    fun deleteServerFile(f: ServerFile) = launchSafe { api.delete("/api/files/${f.id}") }
    fun cancelJob(j: Job) = launchSafe { api.post("/api/jobs/${j.id}/cancel") }

    fun queueRemove(id: String) = launchSafe { _ui.update { it.copy(queue = Parse.queue(api.delete("/api/queue/$id"))) } }
    fun queueUp(id: String) = launchSafe { _ui.update { it.copy(queue = Parse.queue(api.post("/api/queue/$id/up"))) } }
    fun queuePause(p: Boolean) = launchSafe { _ui.update { it.copy(queue = Parse.queue(api.post("/api/queue/pause", JSONObject().put("paused", p)))) } }
    fun queueGo() = launchSafe { api.post("/api/queue/go"); toast("Đang chép & in file kế tiếp…") }

    fun listPrinter(path: String) = listPrinter(listOf(path))

    /** list several printer folders one after another (the ESP32 runs one FTPS job at a time) */
    fun listPrinter(paths: List<String>) {
        _ui.update { it.copy(loadingFiles = true) }
        launchSafe {
            try { for (p in paths) api.post("/api/printer/ls", JSONObject().put("path", p)) } finally { _ui.update { it.copy(loadingFiles = false) } }
        }
    }

    fun addPrinterFileToQueue(path: String, plate: Int, o: PrintOptions) = launchSafe {
        val q = api.post("/api/queue", JSONObject().put("source", "printer").put("path", path).put("plate", plate).put("options", o.json()))
        _ui.update { it.copy(queue = Parse.queue(q)) }
        toast("Đã thêm vào hàng đợi")
    }

    /** ask the server to read plates / thumbnails of a printer file now (if not cached yet) */
    fun requestMeta(path: String) = viewModelScope.launch {
        runCatching {
            val j = api.get("/api/printer/meta?path=" + Uri.encode(path))
            Parse.pmeta(j)?.takeIf { j.has("plates") }?.let { pm -> _ui.update { it.copy(pmeta = it.pmeta + (path to pm)) } }
        }
    }

    fun printerThumb(path: String, plate: Int): String =
        api.url("/api/printer/thumb?path=" + Uri.encode(path) + "&plate=$plate&v=" + (_ui.value.pmeta[path]?.v ?: ""))

    fun deletePrinterFile(path: String) = launchSafe { api.post("/api/printer/rm", JSONObject().put("path", path)); toast("Đã xoá") }

    private fun harvestReady(settings: JSONObject?): Boolean =
        settings?.optJSONObject("harvest")?.let { it.optBoolean("ack") && it.optBoolean("dryRunOk") } ?: false

    fun printFromSd(path: String, plate: Int, o: PrintOptions) = launchSafe {
        api.post("/api/printer/print", JSONObject().put("path", path).put("plate", plate).put("options", o.json()))
        toast(if (o.harvest) "Đang tải file từ USB để chèn quy trình gạt, sẽ tự in khi xong…" else "Đã gửi lệnh in")
    }

    // ------------------------------------------------------------ AI
    fun aiCheckNow() = launchSafe {
        toast("AI đang xem camera…")
        val r = api.post("/api/ai/check")
        toast("AI: ${Ai.VERDICT[r.optString("verdict")] ?: r.optString("verdict")} · ${r.optString("summary")}")
    }

    private fun applied(r: JSONObject) {
        val ok = r.optJSONArray("applied")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
        val bad = r.optJSONArray("failed")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
        toast(if (ok.isNotEmpty()) "Đã áp dụng: ${ok.joinToString(", ")}" else "Không áp dụng được: ${bad.joinToString(", ")}")
    }

    fun aiApplySuggestion(id: String) = launchSafe { applied(api.post("/api/ai/apply", JSONObject().put("suggestion", id))) }
    fun aiDismiss(id: String) = launchSafe { api.post("/api/ai/suggestions/$id/dismiss") }
    fun aiApplyActions(list: List<AiAction>) = launchSafe {
        applied(api.post("/api/ai/apply", JSONObject().put("actions", JSONArray(list.map { it.json() }))))
    }

    /** advice for a server file (fileId) or a file on the printer USB (path); throws on error */
    suspend fun aiAdvise(fileId: String?, path: String?, plate: Int, material: String? = null, force: Boolean = false): AiAdvice {
        val b = JSONObject().put("plate", plate).put("force", force)
        if (fileId != null) b.put("fileId", fileId)
        if (path != null) b.put("path", path)
        if (material != null) b.put("material", material)
        return Ai.advice(api.post("/api/ai/advise", b))
    }

    fun loadHistory() = launchSafe { _ui.update { it.copy(history = Parse.history(api.get("/api/history"))) } }

    override fun onCleared() { stopLive() }
}
