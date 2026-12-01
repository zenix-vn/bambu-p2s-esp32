package vn.zenix.p2sbridge.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.unit.sp
import vn.zenix.p2sbridge.data.Ams
import vn.zenix.p2sbridge.data.Material
import vn.zenix.p2sbridge.data.PrinterStatus
import vn.zenix.p2sbridge.data.Tray
import vn.zenix.p2sbridge.ui.AppViewModel
import vn.zenix.p2sbridge.ui.components.*
import vn.zenix.p2sbridge.ui.theme.P2SColors

/** Drying presets for the AMS 2 Pro (max 65 °C). */
private data class DryPreset(val name: String, val temp: Int, val hours: Int)
private val DRY_PRESETS = listOf(
    DryPreset("PLA", 55, 8), DryPreset("PETG", 65, 8), DryPreset("TPU", 65, 8),
    DryPreset("ABS", 65, 8), DryPreset("ASA", 65, 8), DryPreset("PA / PC", 65, 12),
)

/** Common filament colours for the tray editor. */
private val SWATCHES = listOf(
    "FFFFFF", "898989", "000000", "C12E1E", "F98C36", "F4EE2A", "057748", "00AE42",
    "0A2989", "56B7E6", "8E44AD", "EC008C", "A6634B", "D3B7A7", "B8CD5C", "C0C0C0",
)

private data class Ask(val title: String, val text: String, val confirm: String, val danger: Boolean, val run: () -> Unit)

private fun fmtDry(min: Int) = if (min >= 60) "${min / 60}h${"%02d".format(min % 60)}" else "${min} phút"

/** AMS card: trays (tap to load / change filament), humidity, drying (start / stop / time left), unload. */
@Composable
fun AmsCard(vm: AppViewModel, p: PrinterStatus) {
    var ask by remember { mutableStateOf<Ask?>(null) }
    var trayOpen by remember { mutableStateOf<Int?>(null) }
    var dryOpen by remember { mutableStateOf<Int?>(null) }
    ask?.let { a -> ConfirmDialog(a.title, a.text, a.confirm, a.danger, null, { ask = null }, a.run) }

    p.ams.forEachIndexed { ai, a ->
        SectionCard(title = if (p.ams.size > 1) "AMS ${ai + 1}" else "AMS", trailing = {
            Text("Độ ẩm ${if (a.humidityPct > 0) "${a.humidityPct}%" else "mức ${a.humidity}"} · ${a.temp}°C", style = MaterialTheme.typography.bodySmall)
        }) {
            if (a.dryMin > 0) {
                Surface(shape = RoundedCornerShape(14.dp), color = P2SColors.Orange.copy(alpha = 0.12f), modifier = Modifier.fillMaxWidth()) {
                    Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.LocalFireDepartment, null, tint = P2SColors.Orange, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.width(8.dp))
                        Column(Modifier.weight(1f)) {
                            Text("Đang sấy ${a.dryFil} ${a.dryTemp}°C", fontWeight = FontWeight.SemiBold)
                            Text("Còn ${fmtDry(a.dryMin)}" + (if (a.dryHours > 0) " / ${a.dryHours}h" else ""), style = MaterialTheme.typography.bodySmall)
                        }
                        TextButton({
                            ask = Ask("Dừng sấy?", "Dừng sấy nhựa trong AMS ${ai + 1}.", "Dừng sấy", true) {
                                vm.command("dry_stop", "Đã gửi lệnh dừng sấy") { put("ams", ai) }
                            }
                        }) { Text("Dừng", color = P2SColors.Red) }
                    }
                }
                Spacer(Modifier.height(10.dp))
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                a.trays.take(4).forEach { t ->
                    TrayChip(t, p.trayNow == t.idx, Modifier.weight(1f).clip(RoundedCornerShape(16.dp)).clickable { trayOpen = t.idx })
                }
            }
            Text("Chạm vào khay để nạp nhựa hoặc đổi loại nhựa / màu.", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 6.dp))
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton({ dryOpen = ai }, Modifier.weight(1f), shape = RoundedCornerShape(12.dp)) {
                    Icon(Icons.Rounded.LocalFireDepartment, null, Modifier.size(16.dp)); Spacer(Modifier.width(6.dp))
                    Text(if (a.dryMin > 0) "Đổi chế độ sấy" else "Sấy nhựa", fontSize = 13.sp)
                }
                OutlinedButton({
                    ask = Ask("Rút nhựa?", "Rút nhựa đang nạp khỏi đầu in về AMS.", "Rút nhựa", false) {
                        vm.command("unload", "Đã gửi lệnh rút nhựa") { put("confirm", true) }
                    }
                }, Modifier.weight(1f), enabled = !p.printing && p.trayNow != 255, shape = RoundedCornerShape(12.dp)) {
                    Icon(Icons.Rounded.Eject, null, Modifier.size(16.dp)); Spacer(Modifier.width(6.dp)); Text("Rút nhựa", fontSize = 13.sp)
                }
            }
        }
        Spacer(Modifier.height(14.dp))
    }

    trayOpen?.let { idx ->
        p.trays.find { it.idx == idx }?.let { t -> TraySheet(vm, p, t, onClose = { trayOpen = null }) { ask = it } }
    }
    dryOpen?.let { ai -> p.ams.getOrNull(ai)?.let { a -> DrySheet(vm, ai, a) { dryOpen = null } } }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TraySheet(vm: AppViewModel, p: PrinterStatus, t: Tray, onClose: () -> Unit, ask: (Ask) -> Unit) {
    var materials by remember { mutableStateOf<List<Material>>(emptyList()) }
    var loadErr by remember { mutableStateOf("") }
    LaunchedEffect(Unit) { runCatching { vm.materials() }.onSuccess { materials = it }.onFailure { loadErr = it.message ?: "lỗi" } }
    var mat by remember { mutableStateOf<Material?>(null) }
    LaunchedEffect(materials) { if (mat == null) mat = materials.find { it.id == t.infoIdx && it.type == t.type } ?: materials.find { it.id == t.infoIdx } }
    var color by remember { mutableStateOf(t.color.take(6).uppercase().ifEmpty { "FFFFFF" }) }
    var menu by remember { mutableStateOf(false) }

    ModalBottomSheet(onDismissRequest = onClose, containerColor = MaterialTheme.colorScheme.surfaceContainer) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 28.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(36.dp).clip(CircleShape).background(if (t.present) parseHex(t.color) else Color.Transparent).border(2.dp, Color.White.copy(alpha = 0.25f), CircleShape))
                Spacer(Modifier.width(12.dp))
                Column {
                    Text("Khay ${t.label}", style = MaterialTheme.typography.titleLarge)
                    Text(if (t.present) "${t.type}" + (if (t.tmax > 0) " · ${t.tmin}–${t.tmax}°C" else "") + (if (t.infoIdx.isNotEmpty()) " · ${t.infoIdx}" else "") else "Khay trống",
                        style = MaterialTheme.typography.bodySmall)
                }
            }
            Spacer(Modifier.height(16.dp))
            Button({
                ask(Ask("Nạp nhựa ${t.label}?", "Nạp ${t.type} từ khay ${t.label} vào đầu in. Máy sẽ cắt và đẩy nhựa cũ ra.", "Nạp nhựa", false) {
                    vm.command("load", "Đã gửi lệnh nạp nhựa") { put("tray", t.idx); put("confirm", true) }
                })
                onClose()
            }, Modifier.fillMaxWidth().heightIn(min = 50.dp), enabled = t.present && !p.printing && p.trayNow != t.idx, shape = RoundedCornerShape(14.dp)) {
                Icon(Icons.Rounded.Login, null, Modifier.size(18.dp)); Spacer(Modifier.width(8.dp))
                Text(if (p.trayNow == t.idx) "Khay này đang được nạp" else "Nạp nhựa khay này")
            }
            if (p.printing) Text("Không nạp / rút nhựa được khi máy đang in.", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 4.dp))

            Spacer(Modifier.height(20.dp))
            Text("Đổi loại nhựa / màu", style = MaterialTheme.typography.titleMedium)
            Text("Dùng khi khay không có RFID (nhựa không phải Bambu) hoặc bạn vừa thay cuộn khác.", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(10.dp))
            Box {
                OutlinedButton({ menu = true }, Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp), enabled = materials.isNotEmpty()) {
                    Text(mat?.let { "${it.name}  (${it.tmin}–${it.tmax}°C)" } ?: if (loadErr.isNotEmpty()) "Lỗi: $loadErr" else if (materials.isEmpty()) "Đang tải danh sách nhựa…" else "Chọn loại nhựa",
                        Modifier.weight(1f), maxLines = 1)
                    Icon(Icons.Rounded.ArrowDropDown, null)
                }
                DropdownMenu(menu, { menu = false }, Modifier.heightIn(max = 420.dp)) {
                    materials.forEach { m ->
                        DropdownMenuItem({ Text("${m.name}  ·  ${m.tmin}–${m.tmax}°C", fontSize = 14.sp) }, { mat = m; menu = false })
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
            Text("Màu", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(6.dp))
            SWATCHES.chunked(8).forEach { row ->
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(bottom = 8.dp)) {
                    row.forEach { c ->
                        val sel = c.equals(color, true)
                        Box(Modifier.weight(1f).aspectRatio(1f).clip(CircleShape).background(parseHex(c))
                            .border(if (sel) 3.dp else 1.dp, if (sel) P2SColors.Accent else Color.White.copy(alpha = 0.2f), CircleShape)
                            .clickable { color = c })
                    }
                }
            }
            OutlinedTextField(color, { color = it.uppercase().filter { ch -> ch in "0123456789ABCDEF" }.take(6) },
                label = { Text("Mã màu (RRGGBB)") }, singleLine = true, modifier = Modifier.fillMaxWidth(),
                leadingIcon = { Box(Modifier.size(20.dp).clip(CircleShape).background(parseHex(color))) })
            Spacer(Modifier.height(14.dp))
            Button({
                val m = mat ?: return@Button
                vm.command("ams_set", "Đã cập nhật khay ${t.label}") {
                    put("tray", t.idx); put("type", m.type); put("idx", m.id); put("tmin", m.tmin); put("tmax", m.tmax); put("color", color)
                }
                onClose()
            }, Modifier.fillMaxWidth().heightIn(min = 50.dp), enabled = mat != null && color.length == 6, shape = RoundedCornerShape(14.dp)) {
                Icon(Icons.Rounded.Save, null, Modifier.size(18.dp)); Spacer(Modifier.width(8.dp)); Text("Lưu cho khay ${t.label}")
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DrySheet(vm: AppViewModel, ai: Int, a: Ams, onClose: () -> Unit) {
    var temp by remember { mutableFloatStateOf((if (a.dryTemp > 0) a.dryTemp else 55).toFloat()) }
    var hours by remember { mutableFloatStateOf((if (a.dryHours > 0) a.dryHours else 8).toFloat()) }
    // filament type sent with the command (P2S firmware rejects drying without it)
    var fil by remember { mutableStateOf(a.dryFil.ifEmpty { a.trays.firstOrNull { it.present }?.type?.substringBefore('-')?.ifEmpty { null } ?: "PLA" }) }
    ModalBottomSheet(onDismissRequest = onClose, containerColor = MaterialTheme.colorScheme.surfaceContainer) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 28.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Rounded.LocalFireDepartment, null, tint = P2SColors.Orange)
                Spacer(Modifier.width(8.dp))
                Text("Sấy nhựa AMS ${ai + 1}", style = MaterialTheme.typography.titleLarge)
            }
            Text("Độ ẩm hiện tại ${if (a.humidityPct > 0) "${a.humidityPct}%" else "mức ${a.humidity}"} · ${a.temp}°C. AMS 2 Pro sấy tối đa 65°C.",
                style = MaterialTheme.typography.bodySmall)
            if (a.dryMin > 0) Text("Đang sấy ${a.dryFil} ${a.dryTemp}°C, còn ${fmtDry(a.dryMin)}.", color = P2SColors.Orange, style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.padding(top = 6.dp))
            Spacer(Modifier.height(14.dp))
            Text("Chọn nhanh theo loại nhựa", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(6.dp))
            DRY_PRESETS.chunked(3).forEach { row ->
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(bottom = 8.dp)) {
                    row.forEach { pr ->
                        val sel = temp.toInt() == pr.temp && hours.toInt() == pr.hours
                        FilterChip(sel, { temp = pr.temp.toFloat(); hours = pr.hours.toFloat(); fil = pr.name.substringBefore(' ') },
                            { Text("${pr.name}\n${pr.temp}° · ${pr.hours}h", fontSize = 12.sp, lineHeight = 14.sp) }, Modifier.weight(1f))
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
            Text("Nhựa: $fil · Nhiệt độ: ${temp.toInt()}°C", style = MaterialTheme.typography.bodyMedium)
            Slider(temp, { temp = it }, valueRange = 45f..65f, steps = 19)
            Text("Thời gian: ${hours.toInt()} giờ", style = MaterialTheme.typography.bodyMedium)
            Slider(hours, { hours = it }, valueRange = 1f..24f, steps = 22)
            Spacer(Modifier.height(10.dp))
            Button({
                vm.command("dry_start", "Đã gửi lệnh sấy ${temp.toInt()}°C trong ${hours.toInt()} giờ") { put("ams", ai); put("temp", temp.toInt()); put("hours", hours.toInt()); put("fil", fil) }
                onClose()
            }, Modifier.fillMaxWidth().heightIn(min = 52.dp), shape = RoundedCornerShape(14.dp)) {
                Icon(Icons.Rounded.PlayArrow, null); Spacer(Modifier.width(8.dp)); Text(if (a.dryMin > 0) "Sấy lại với cài đặt này" else "Bắt đầu sấy")
            }
            if (a.dryMin > 0) {
                Spacer(Modifier.height(8.dp))
                OutlinedButton({ vm.command("dry_stop", "Đã gửi lệnh dừng sấy") { put("ams", ai) }; onClose() },
                    Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) { Text("Dừng sấy", color = P2SColors.Red) }
            }
        }
    }
}
