package vn.zenix.p2sbridge.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import vn.zenix.p2sbridge.data.Ai
import vn.zenix.p2sbridge.data.AiAdvice
import vn.zenix.p2sbridge.ui.AppViewModel
import vn.zenix.p2sbridge.ui.UiState
import vn.zenix.p2sbridge.ui.components.SectionCard
import vn.zenix.p2sbridge.ui.theme.P2SColors
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val hm = SimpleDateFormat("HH:mm", Locale("vi"))

private fun verdictColor(v: String) = when (v) {
    "failure", "high" -> P2SColors.Red
    "warning", "medium" -> P2SColors.Yellow
    else -> P2SColors.Green
}

@Composable
private fun Pill(text: String, color: Color) {
    Text(text, Modifier.clip(RoundedCornerShape(99.dp)).background(color.copy(alpha = 0.16f)).padding(horizontal = 10.dp, vertical = 3.dp),
        color = color, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold)
}

/** Status screen: the last AI check, pending parameter suggestions (apply / dismiss), "check now". */
@Composable
fun AiCard(vm: AppViewModel, ui: UiState) {
    val a = ui.ai ?: return
    if (!a.ready) return  // configured on the web app (key + model)
    val printing = ui.status?.state == "RUNNING" || ui.status?.state == "PAUSE"
    SectionCard(title = "AI giám sát", trailing = {
        Text(when {
            a.busy -> "đang kiểm tra…"
            !a.enabled -> "tự động: tắt"
            printing && a.nextAt > 0 -> "lần tới ${hm.format(Date(a.nextAt))}"
            else -> "tự động: bật"
        }, style = MaterialTheme.typography.labelMedium, color = P2SColors.Muted)
    }) {
        val l = a.last
        if (l != null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Pill(Ai.VERDICT[l.verdict] ?: l.verdict, verdictColor(l.verdict))
                Spacer(Modifier.width(8.dp))
                Text("độ chắc ${Ai.CONF[l.confidence] ?: l.confidence} · ${hm.format(Date(l.at))}" + (if (l.layer > 0) " · lớp ${l.layer}" else "") +
                    (if (!l.visible) " · ảnh không rõ" else ""), style = MaterialTheme.typography.bodySmall, color = P2SColors.Muted)
            }
            Spacer(Modifier.height(6.dp))
            Text(l.summary, style = MaterialTheme.typography.bodyMedium)
            l.issues.forEach { i ->
                Text("⚠ ${Ai.ISSUE[i.type] ?: i.type}: ${i.detail}", style = MaterialTheme.typography.bodySmall, color = P2SColors.Muted,
                    modifier = Modifier.padding(top = 2.dp))
            }
        } else {
            Text(if (a.enabled) "AI tự xem camera mỗi ${a.intervalMin} phút khi máy đang in (từ lớp thứ 2), tự tạm dừng nếu chắc chắn in hỏng."
                 else "Giám sát tự động đang tắt (bật trên trang web: Nhật ký → AI).", style = MaterialTheme.typography.bodySmall)
        }
        if (a.lastError.isNotEmpty()) Text(a.lastError, style = MaterialTheme.typography.bodySmall, color = P2SColors.Yellow, modifier = Modifier.padding(top = 6.dp))

        a.suggestions.forEach { sg ->
            Surface(Modifier.fillMaxWidth().padding(top = 12.dp), shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHigh) {
                Column(Modifier.padding(12.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.Lightbulb, null, tint = P2SColors.Yellow, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Đề xuất · ${hm.format(Date(sg.at))}", style = MaterialTheme.typography.titleSmall)
                    }
                    sg.actions.forEach { x ->
                        Text("• ${x.text}: ${x.reason}", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 4.dp))
                    }
                    Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button({ vm.aiApplySuggestion(sg.id) }, shape = RoundedCornerShape(12.dp)) { Text("Áp dụng") }
                        OutlinedButton({ vm.aiDismiss(sg.id) }, shape = RoundedCornerShape(12.dp)) { Text("Bỏ qua") }
                    }
                }
            }
        }
        Row(Modifier.padding(top = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedButton({ vm.aiCheckNow() }, enabled = !a.busy && ui.status?.online == true, shape = RoundedCornerShape(12.dp)) {
                Icon(Icons.Rounded.PhotoCamera, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Kiểm tra ngay")
            }
            Spacer(Modifier.weight(1f))
            if (a.spentUsd > 0) Text("~$%.3f".format(Locale.US, a.spentUsd), style = MaterialTheme.typography.bodySmall, color = P2SColors.Muted)
        }
    }
}

/**
 * "AI advice" inside the print / slice sheets. [onAdvice] lets the slice sheet pick the recommended profile.
 */
@Composable
fun AiAdviceBlock(vm: AppViewModel, ui: UiState, fileId: String?, path: String?, plate: Int, material: String? = null,
                  label: String = "AI tư vấn thông số", onAdvice: (AiAdvice) -> Unit = {}) {
    if (ui.ai?.ready != true) return
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var adv by remember(fileId, path, plate) { mutableStateOf<AiAdvice?>(null) }
    var err by remember { mutableStateOf("") }
    fun run(force: Boolean) {
        busy = true; err = ""
        scope.launch {
            runCatching { vm.aiAdvise(fileId, path, plate, material, force) }
                .onSuccess { adv = it; onAdvice(it) }
                .onFailure { err = it.message ?: "Lỗi" }
            busy = false
        }
    }
    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
        FilledTonalButton({ run(adv != null) }, enabled = !busy, shape = RoundedCornerShape(12.dp)) {
            if (busy) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp) else Icon(Icons.Rounded.AutoAwesome, null, Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
            Text(if (busy) "AI đang xem file…" else if (adv != null) "Hỏi lại AI" else label)
        }
        if (err.isNotEmpty()) Text(err, color = P2SColors.Red, style = MaterialTheme.typography.bodySmall)
        adv?.let { a ->
            Surface(Modifier.fillMaxWidth().padding(top = 8.dp), shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHigh) {
                Column(Modifier.padding(12.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Pill(mapOf("low" to "Rủi ro thấp", "medium" to "Rủi ro vừa", "high" to "Rủi ro cao")[a.risk] ?: a.risk, verdictColor(a.risk))
                    }
                    Text(a.summary, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 6.dp))
                    a.settings.forEach { s ->
                        HorizontalDivider(Modifier.padding(vertical = 6.dp), color = MaterialTheme.colorScheme.outlineVariant)
                        Row {
                            Text(s.name, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold)
                            Text("${s.current.ifEmpty { "—" }} → ", style = MaterialTheme.typography.bodySmall, color = P2SColors.Muted)
                            Text(s.recommended, style = MaterialTheme.typography.bodySmall, color = P2SColors.Accent, fontWeight = FontWeight.Bold)
                        }
                        Text(s.reason, style = MaterialTheme.typography.bodySmall, color = P2SColors.Muted)
                    }
                    if (a.sliceReason.isNotEmpty()) Text("🧩 " + (if (a.sliceProcess.isNotEmpty()) "${a.sliceProcess} · " else "") +
                        (if (a.sliceSupport) "cần support" else "không cần support") + ": ${a.sliceReason}",
                        style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 8.dp))
                    a.warnings.forEach { Text("⚠ $it", style = MaterialTheme.typography.bodySmall, color = P2SColors.Yellow, modifier = Modifier.padding(top = 4.dp)) }
                    if (a.runtime.isNotEmpty()) {
                        Text("Chỉnh khi đang in:", style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 8.dp))
                        a.runtime.forEach { Text("• ${it.text}: ${it.reason}", style = MaterialTheme.typography.bodySmall) }
                        val printing = ui.status?.state == "RUNNING" || ui.status?.state == "PAUSE"
                        if (printing) TextButton({ vm.aiApplyActions(a.runtime) }) { Text("Áp dụng ngay cho bản in đang chạy") }
                    }
                    Text("${a.model} · ~$%.4f".format(Locale.US, a.cost), style = MaterialTheme.typography.labelSmall, color = P2SColors.Muted,
                        modifier = Modifier.padding(top = 6.dp))
                }
            }
        }
    }
}
