package vn.zenix.p2sbridge.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import org.json.JSONObject
import vn.zenix.p2sbridge.ui.AppViewModel
import vn.zenix.p2sbridge.ui.HARVEST_MATERIALS
import vn.zenix.p2sbridge.ui.UiState
import vn.zenix.p2sbridge.ui.components.*
import vn.zenix.p2sbridge.ui.theme.P2SColors

/** The checklist the user confirms once (same items as the web app). */
private val CHECKLIST = listOf(
    "Tấm PEI lắp đúng 2 chốt phía sau",
    "Khe hở bên trái bàn (phía camera) thông, không có dây hay vật cản",
    "Tôi sẽ lấy các vật đã rơi dưới đáy buồng in ra thường xuyên",
    "Khi slice: bật bed leveling, vật thấp hơn giới hạn và nằm trong vùng Y cho phép",
)

/** Sweep parameters: key in settings.harvest, label, unit, server limits. */
private data class Param(val key: String, val label: String, val min: Double, val max: Double, val decimals: Boolean = false)
private val PARAMS = listOf(
    Param("coolMin", "Chờ bàn nguội (phút)", 0.0, 60.0),
    Param("maxHeight", "Chiều cao vật tối đa (mm)", 3.0, 120.0),
    Param("pushZ", "Độ cao đầu phun khi đẩy (mm)", 0.8, 10.0, true),
    Param("nudge", "Mỗi lần đẩy nhẹ (mm)", 0.0, 10.0, true),
    Param("nudges", "Số vòng đẩy nhẹ", 0.0, 6.0),
    Param("pushSpeed", "Tốc độ đẩy sang trái (mm/phút)", 300.0, 6000.0),
    Param("leftX", "Đẩy tới X (mm, qua mép trái)", -30.0, 0.0),
    Param("clearYMin", "Vùng Y cho phép: từ (mm)", -10.0, 200.0),
    Param("clearYMax", "Vùng Y cho phép: đến (mm)", 50.0, 256.0),
    Param("autoContinueSec", "Đếm ngược trước file kế tiếp (giây)", 30.0, 1800.0),
)

/** Card in Settings: state of the part removal + button to open the setup sheet. */
@Composable
fun HarvestSettingsCard(vm: AppViewModel, ui: UiState) {
    var open by remember { mutableStateOf(false) }
    if (open) HarvestSetupSheet(vm, ui) { open = false }
    val c = ui.harvestCfg
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(P2SIcons.Sweep, null, tint = if (ui.harvestReady) P2SColors.Green else P2SColors.Muted)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text("Gạt vật khi in xong", style = MaterialTheme.typography.titleMedium)
                Text(
                    when {
                        c == null -> "Đang tải…"
                        ui.harvestReady -> "Sẵn sàng · chờ nguội ${c.optInt("coolMin")} phút · chỉ ${HARVEST_MATERIALS.joinToString(", ")}"
                        !c.optBoolean("ack") -> "Chưa xác nhận checklist"
                        else -> "Chưa chạy thử trên không"
                    },
                    style = MaterialTheme.typography.bodySmall, color = if (ui.harvestReady) P2SColors.Green else P2SColors.Yellow,
                )
            }
            FilledTonalButton({ open = true }, shape = RoundedCornerShape(12.dp)) { Text(if (ui.harvestReady) "Cài đặt" else "Thiết lập") }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HarvestSetupSheet(vm: AppViewModel, ui: UiState, onClose: () -> Unit) {
    val c = ui.harvestCfg ?: JSONObject()
    val idle = ui.status?.printing != true
    var checks by remember { mutableStateOf(List(CHECKLIST.size) { c.optBoolean("ack") }) }
    var askDry by remember { mutableStateOf(false) }
    var dryStarted by remember { mutableStateOf(false) }
    if (askDry) ConfirmDialog("Chạy thử trên không?",
        "Bàn in phải TRỐNG. Máy sẽ về gốc (G28) rồi chạy toàn bộ đường gạt ở độ cao an toàn và đi dọc khe trái. " +
            "Hãy quan sát: đầu in không được chạm vào thành buồng hay vật gì.", "Chạy thử", onDismiss = { askDry = false }) {
        vm.harvestDryRun(); dryStarted = true
    }
    ModalBottomSheet(onDismissRequest = onClose, containerColor = MaterialTheme.colorScheme.surfaceContainer) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 28.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(P2SIcons.Sweep, null, tint = P2SColors.Green)
                Spacer(Modifier.width(8.dp))
                Text("Gạt vật khi in xong", style = MaterialTheme.typography.titleLarge)
            }
            Text("Sau lớp cuối, máy chờ bàn nguội, đẩy nhẹ để vật bong ra rồi đẩy vật sang trái, rơi xuống khe giữa bàn và thành buồng (phía camera). " +
                "Không bao giờ đẩy ra phía trước (tấm PEI chỉ giữ bằng 2 chốt phía sau).", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(10.dp))
            Surface(shape = RoundedCornerShape(12.dp), color = P2SColors.Green.copy(alpha = 0.12f)) {
                Text("Chỉ áp dụng cho nhựa dễ bong khỏi PEI khi nguội: ${HARVEST_MATERIALS.joinToString(", ")} (kể cả loại -CF, Silk…). " +
                    "PETG, TPU, PC, PA… bám chặt hoặc dẻo nên tự động bị loại, file đó in bình thường và cần dọn tay.",
                    Modifier.padding(12.dp), style = MaterialTheme.typography.bodySmall)
            }

            Step(1, "Xác nhận checklist", c.optBoolean("ack"))
            CHECKLIST.forEachIndexed { i, t ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checks[i], { v -> checks = checks.toMutableList().also { it[i] = v } })
                    Text(t, style = MaterialTheme.typography.bodyMedium)
                }
            }
            val allChecked = checks.all { it }
            if (allChecked != c.optBoolean("ack")) Button({ vm.saveHarvest(if (allChecked) "Đã xác nhận checklist" else "Đã bỏ xác nhận") { put("ack", allChecked) } },
                Modifier.fillMaxWidth().padding(top = 4.dp), shape = RoundedCornerShape(12.dp)) { Text(if (allChecked) "Lưu xác nhận" else "Bỏ xác nhận") }

            Step(2, "Chạy thử trên không", c.optBoolean("dryRunOk"))
            Text("Máy về gốc rồi chạy đường gạt ở độ cao an toàn. Chạy lại mỗi khi đổi X đẩy tới hoặc vùng Y." +
                if (!idle) " Chỉ chạy được khi máy không in." else "", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedButton({ askDry = true }, Modifier.weight(1f), enabled = idle && c.optBoolean("ack"), shape = RoundedCornerShape(12.dp)) {
                    Icon(Icons.Rounded.PlayArrow, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Chạy thử")
                }
                Button({ vm.harvestDryRunOk() }, Modifier.weight(1f), enabled = c.optBoolean("ack") && (dryStarted || c.optBoolean("dryRunOk")) && !c.optBoolean("dryRunOk"),
                    shape = RoundedCornerShape(12.dp)) {
                    Icon(Icons.Rounded.Check, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Đường đi đúng")
                }
            }

            Step(3, "Thông số", null)
            ParamsEditor(vm, c)
        }
    }
}

@Composable
private fun Step(n: Int, title: String, done: Boolean?) {
    Row(Modifier.padding(top = 18.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Surface(shape = RoundedCornerShape(50), color = if (done == true) P2SColors.Green else MaterialTheme.colorScheme.surfaceContainerHigh) {
            Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                if (done == true) Icon(Icons.Rounded.Check, null, Modifier.size(16.dp), tint = Color.Black)
                else Text("$n", style = MaterialTheme.typography.labelMedium)
            }
        }
        Spacer(Modifier.width(10.dp))
        Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
private fun ParamsEditor(vm: AppViewModel, c: JSONObject) {
    fun fmt(p: Param) = c.optDouble(p.key, 0.0).let { if (p.decimals) it.toString() else it.toLong().toString() }
    var values by remember(c.toString()) { mutableStateOf(PARAMS.associate { it.key to fmt(it) }) }
    val bad = PARAMS.filter { p -> values[p.key]?.toDoubleOrNull()?.let { it < p.min || it > p.max } ?: true }.map { it.key }.toSet()
    val changed = PARAMS.any { values[it.key] != fmt(it) }
    PARAMS.forEach { p ->
        Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(p.label, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            OutlinedTextField(values[p.key].orEmpty(), { v -> values = values + (p.key to v.filter { ch -> ch.isDigit() || ch == '.' || ch == '-' }) },
                Modifier.width(96.dp), singleLine = true, isError = p.key in bad,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
        }
    }
    if (bad.isNotEmpty()) Text("Giá trị ngoài giới hạn: " + PARAMS.filter { it.key in bad }.joinToString { "${it.label} (${it.min.toInt()}..${it.max.toInt()})" },
        style = MaterialTheme.typography.bodySmall, color = P2SColors.Red)
    val pathChanged = listOf("leftX", "clearYMin", "clearYMax").any { k -> values[k] != fmt(PARAMS.first { it.key == k }) }
    if (pathChanged && c.optBoolean("dryRunOk")) Text("Đổi X đẩy tới hoặc vùng Y sẽ phải chạy thử lại.", style = MaterialTheme.typography.bodySmall, color = P2SColors.Yellow)
    Button({
        vm.saveHarvest("Đã lưu thông số gạt vật") { PARAMS.forEach { p -> values[p.key]?.toDoubleOrNull()?.let { put(p.key, it) } } }
    }, Modifier.fillMaxWidth().padding(top = 8.dp), enabled = changed && bad.isEmpty(), shape = RoundedCornerShape(12.dp)) { Text("Lưu thông số") }
}
