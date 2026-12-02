package vn.zenix.p2sbridge.data

import org.json.JSONArray
import org.json.JSONObject

/** AI (OpenRouter on the server): failure checks during prints, parameter suggestions, print advice. */
data class AiAction(val cmd: String, val value: Double, val reason: String) {
    val text: String get() = Ai.actionText(this)
    fun json(): JSONObject = JSONObject().put("cmd", cmd).put("value", value).put("reason", reason)
}
data class AiIssue(val type: String, val detail: String)
data class AiCheck(
    val at: Long, val verdict: String, val confidence: String, val visible: Boolean, val summary: String,
    val issues: List<AiIssue>, val layer: Int,
)
data class AiSuggestion(val id: String, val at: Long, val summary: String, val actions: List<AiAction>)
data class AiState(
    val enabled: Boolean = false, val ready: Boolean = false, val model: String = "", val intervalMin: Int = 5,
    val nextAt: Long = 0, val busy: Boolean = false, val spentUsd: Double = 0.0, val lastError: String = "",
    val last: AiCheck? = null, val suggestions: List<AiSuggestion> = emptyList(),
)
data class AiSetting(val name: String, val current: String, val recommended: String, val reason: String)
data class AiAdvice(
    val summary: String, val risk: String, val settings: List<AiSetting>, val warnings: List<String>, val runtime: List<AiAction>,
    val sliceProcess: String, val sliceSupport: Boolean, val sliceReason: String, val model: String, val cost: Double,
)

object Ai {
    val VERDICT = mapOf("ok" to "Ổn", "warning" to "Cảnh báo", "failure" to "In hỏng")
    val CONF = mapOf("low" to "thấp", "medium" to "vừa", "high" to "cao")
    val ISSUE = mapOf(
        "spaghetti" to "Rối sợi", "detached" to "Vật bong khỏi bàn", "layer_shift" to "Lệch lớp", "blob" to "Cục nhựa bám đầu phun",
        "warping" to "Cong vênh", "stringing" to "Kéo sợi", "under_extrusion" to "Thiếu nhựa", "over_extrusion" to "Thừa nhựa",
        "nozzle_clog" to "Tắc đầu phun", "poor_adhesion" to "Bám bàn kém", "support_failure" to "Support hỏng", "curling" to "Mép cong lên", "other" to "Khác",
    )
    private val CMD = mapOf("speed" to "Tốc độ", "nozzle_temp" to "Nhiệt đầu phun", "bed_temp" to "Nhiệt bàn",
        "part_fan" to "Quạt làm mát", "aux_fan" to "Quạt phụ", "chamber_fan" to "Quạt buồng")
    private val SPEED = listOf("", "Im lặng", "Tiêu chuẩn", "Thể thao", "Tốc độ cao")

    fun actionText(a: AiAction): String {
        val v = a.value.toInt()
        val value = when {
            a.cmd == "speed" -> SPEED.getOrNull(v)?.takeIf { it.isNotEmpty() } ?: "$v"
            a.cmd.endsWith("_temp") -> "$v°C"
            else -> "$v%"
        }
        return "${CMD[a.cmd] ?: a.cmd}: $value"
    }

    private fun JSONArray?.objs() = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }
    private fun actions(a: JSONArray?) = a.objs().map { AiAction(it.optString("cmd"), it.optDouble("value", 0.0), it.optString("reason")) }

    fun check(o: JSONObject?): AiCheck? = o?.let {
        AiCheck(it.optLong("at"), it.optString("verdict"), it.optString("confidence"), it.optBoolean("visible", true), it.optString("summary"),
            it.optJSONArray("issues").objs().map { i -> AiIssue(i.optString("type"), i.optString("detail")) }, it.optInt("layer"))
    }

    fun state(o: JSONObject?): AiState? = o?.let {
        AiState(
            it.optBoolean("enabled"), it.optBoolean("ready"), it.optString("model"), it.optInt("intervalMin", 5), it.optLong("nextAt"),
            it.optBoolean("busy"), it.optDouble("spentUsd", 0.0), it.optString("lastError"), check(it.optJSONObject("last")),
            it.optJSONArray("suggestions").objs().map { s -> AiSuggestion(s.optString("id"), s.optLong("at"), s.optString("summary"), actions(s.optJSONArray("actions"))) },
        )
    }

    fun advice(r: JSONObject): AiAdvice {
        val a = r.optJSONObject("advice") ?: JSONObject()
        val sl = a.optJSONObject("slice") ?: JSONObject()
        return AiAdvice(
            a.optString("summary"), a.optString("risk", "medium"),
            a.optJSONArray("settings").objs().map { AiSetting(it.optString("name"), it.optString("current"), it.optString("recommended"), it.optString("reason")) },
            a.optJSONArray("warnings")?.let { w -> (0 until w.length()).map { w.optString(it) } } ?: emptyList(),
            actions(a.optJSONArray("runtime")), sl.optString("process"), sl.optBoolean("support"), sl.optString("reason"),
            r.optString("model"), r.optDouble("cost", 0.0),
        )
    }
}
