package vn.zenix.p2sbridge.ui.screens

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import vn.zenix.p2sbridge.data.PrinterStatus
import vn.zenix.p2sbridge.ui.AppViewModel
import vn.zenix.p2sbridge.ui.UiState
import vn.zenix.p2sbridge.ui.components.*
import vn.zenix.p2sbridge.ui.theme.P2SColors
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class StateLook(val label: String, val color: Color)

fun stateLook(ui: UiState): StateLook {
    val p = ui.status
    return when {
        !ui.device.online -> StateLook("ESP32 offline", P2SColors.Red)
        p == null -> StateLook("Đang tải…", P2SColors.Muted)
        p.paused -> StateLook("Đang chép file", P2SColors.Accent)
        !p.online -> StateLook("Mất kết nối máy in", P2SColors.Red)
        p.hv?.phase == "finishing" -> StateLook("Đang kết thúc in", P2SColors.Accent)
        p.hv?.phase == "cooling" -> StateLook("Chờ nguội để gạt", P2SColors.Green)
        p.hv?.phase == "sweeping" -> StateLook("Đang gạt sản phẩm", P2SColors.Green)
        p.state == "RUNNING" -> StateLook("Đang in", P2SColors.Green)
        p.state == "PAUSE" -> StateLook("Tạm dừng", P2SColors.Yellow)
        p.state == "FINISH" -> StateLook("Hoàn tất", P2SColors.Accent)
        p.state == "FAILED" -> StateLook("Lỗi / đã dừng", P2SColors.Red)
        p.state == "PREPARE" -> StateLook("Chuẩn bị", P2SColors.Orange)
        p.state == "IDLE" -> StateLook("Sẵn sàng", P2SColors.Accent)
        else -> StateLook(p.state.ifEmpty { "—" }, P2SColors.Muted)
    }
}

private val SPEEDS = listOf("Im lặng", "Tiêu chuẩn", "Thể thao", "Tốc độ cao")
private val clock = SimpleDateFormat("HH:mm", Locale("vi"))

private data class Pending(val title: String, val text: String, val confirm: String, val danger: Boolean, val second: String?, val run: () -> Unit)

@Composable
fun StatusScreen(vm: AppViewModel, ui: UiState) {
    val p = ui.status ?: PrinterStatus()
    val look = stateLook(ui)
    var pending by remember { mutableStateOf<Pending?>(null) }
    pending?.let { d -> ConfirmDialog(d.title, d.text, d.confirm, d.danger, d.second, { pending = null }, d.run) }
    var sheet by remember { mutableStateOf<String?>(null) }
    when (sheet) {
        "nozzle" -> TempSheet(vm, Heater.NOZZLE, p) { sheet = null }
        "bed" -> TempSheet(vm, Heater.BED, p) { sheet = null }
        "chamber" -> ChamberSheet(vm, p) { sheet = null }
    }

    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item { HeroCard(p, look, onPause = {
            pending = Pending("Tạm dừng in?", "Đầu phun sẽ dừng lại trên vật in \"${p.task}\". Bấm Tiếp tục để in tiếp.", "Tạm dừng", false, null) {
                vm.command("pause", "Đã gửi lệnh tạm dừng") { put("confirm", true) }
            }
        }, onResume = { vm.command("resume", "Đã gửi lệnh tiếp tục") }, onStop = {
            pending = Pending("Dừng hẳn lệnh in?", "Lệnh in \"${p.task}\" sẽ bị huỷ.", "Dừng in", true,
                "Xác nhận lần nữa: lệnh in sẽ bị huỷ và KHÔNG THỂ in tiếp được.") {
                vm.command("stop", "Đã gửi lệnh dừng") { put("confirm", true) }
            }
        }) }

        p.hv?.let { hv -> item { HarvestCard(hv) } }

        if (p.problems.isNotEmpty()) item { ProblemsCard(p) }

        item { CameraCard(vm, ui) }

        if (ui.ai?.ready == true) item { AiCard(vm, ui) }

        item {
            // tap a tile to change it, like the temperature boxes in Bambu Studio
            val tap = Modifier.clip(RoundedCornerShape(20.dp))
            val can = p.online && ui.device.online
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                StatTile(P2SIcons.Nozzle, "Đầu phun", "${p.noz.toInt()}° / ${p.nozT.toInt()}°",
                    Modifier.weight(1f).then(tap).clickable(enabled = can) { sheet = "nozzle" }, if (p.nozT > 0) P2SColors.Orange else P2SColors.Accent, "Chạm để chỉnh")
                StatTile(P2SIcons.Bed, "Bàn PEI", "${p.bed.toInt()}° / ${p.bedT.toInt()}°",
                    Modifier.weight(1f).then(tap).clickable(enabled = can) { sheet = "bed" }, if (p.bedT > 0) P2SColors.Orange else P2SColors.Accent, "Chạm để chỉnh")
                StatTile(P2SIcons.Chamber, "Buồng in", "${p.cham.toInt()}°",
                    Modifier.weight(1f).then(tap).clickable(enabled = can) { sheet = "chamber" }, sub = "Quạt ${p.fans.getOrNull(2) ?: 0}%")
            }
        }

        if (p.ams.isNotEmpty()) item { Column { AmsCard(vm, p) } }

        item { ControlsCard(vm, p) }
        item { AdvancedCard(vm, p) { pending = it } }
        item { Spacer(Modifier.height(8.dp)) }
    }
}

/** Harvest progress after the last layer: phase + a countdown that ticks locally every second. */
@Composable
private fun HarvestCard(hv: vn.zenix.p2sbridge.data.Harvest) {
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(hv) { while (true) { now = System.currentTimeMillis(); kotlinx.coroutines.delay(1000) } }
    val left = hv.leftNow(now)
    val mmss = "%d:%02d".format(left / 60, left % 60)
    val (title, text) = when (hv.phase) {
        "finishing" -> "In xong, đang chạy G-code kết thúc" to "Sau đó chờ bàn nguội ${hv.coolMin} phút rồi tự gạt sản phẩm."
        "cooling" -> "Đang chờ bàn nguội để gạt" to "Gạt lúc khoảng ${clock.format(Date(now + left * 1000L))}"
        "sweeping" -> "Đang gạt sản phẩm" to "Đầu phun đi từ phía sau vật ra mép trước bàn."
        "done" -> "Đã gạt sản phẩm" to "Kiểm tra camera để chắc bàn đã sạch."
        "next" -> "Đã gạt sản phẩm" to "File kế tiếp \"${hv.next}\" sẽ tự in."
        else -> return
    }
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(P2SIcons.Sweep, null, tint = P2SColors.Green, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(8.dp))
            Text(title, style = MaterialTheme.typography.titleMedium)
        }
        if (hv.phase == "cooling" || hv.phase == "next") {
            Spacer(Modifier.height(6.dp))
            Text(if (hv.phase == "next") "$left giây" else mmss, fontSize = 34.sp, fontWeight = FontWeight.ExtraBold, color = P2SColors.Green)
        }
        Spacer(Modifier.height(4.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium)
        if (hv.phase == "cooling" && hv.total > 0) {
            Spacer(Modifier.height(10.dp))
            val done = (1f - left.toFloat() / hv.total).coerceIn(0f, 1f)
            LinearProgressIndicator({ done }, Modifier.fillMaxWidth().height(8.dp).clip(RoundedCornerShape(4.dp)), color = P2SColors.Green)
        }
        if (hv.phase == "sweeping") {
            Spacer(Modifier.height(10.dp))
            LinearProgressIndicator(Modifier.fillMaxWidth().height(8.dp).clip(RoundedCornerShape(4.dp)), color = P2SColors.Green)
        }
    }
}

@Composable
private fun HeroCard(p: PrinterStatus, look: StateLook, onPause: () -> Unit, onResume: () -> Unit, onStop: () -> Unit) {
    val ringColor = when (p.state) { "PAUSE" -> P2SColors.Yellow; "FAILED" -> P2SColors.Red; else -> P2SColors.Green }
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Pill(look.label, look.color)
            Spacer(Modifier.weight(1f))
            if (p.layers > 0) Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(P2SIcons.Layers, null, tint = P2SColors.Muted, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(4.dp))
                Text("${p.layer}/${p.layers}", style = MaterialTheme.typography.bodySmall)
            }
        }
        Spacer(Modifier.height(10.dp))
        Text(p.task.ifEmpty { "Chưa có lệnh in" }, style = MaterialTheme.typography.titleLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Spacer(Modifier.height(16.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            ProgressRing(p.pct / 100f, ringColor) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text("${p.pct}%", fontSize = 34.sp, fontWeight = FontWeight.ExtraBold)
                    Text("tiến độ", style = MaterialTheme.typography.bodySmall)
                }
            }
            Spacer(Modifier.width(20.dp))
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                InfoLine(Icons.Rounded.HourglassBottom, "Còn lại", fmtMin(p.remain))
                InfoLine(Icons.Rounded.Schedule, "Xong lúc", if (p.printing && p.remain > 0) clock.format(Date(System.currentTimeMillis() + p.remain * 60_000L)) else "—")
                InfoLine(P2SIcons.Speed, "Tốc độ", SPEEDS.getOrNull(p.speed - 1) ?: "—")
            }
        }
        // only the buttons that make sense right now, so each one is wide enough for its label
        if (p.printing) {
            Spacer(Modifier.height(18.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                if (p.state == "PAUSE") {
                    Button(onResume, Modifier.weight(1f).heightIn(min = 50.dp), shape = RoundedCornerShape(14.dp)) {
                        Icon(Icons.Rounded.PlayArrow, null, Modifier.size(20.dp)); Spacer(Modifier.width(8.dp)); Text("Tiếp tục")
                    }
                } else {
                    FilledTonalButton(onPause, Modifier.weight(1f).heightIn(min = 50.dp), enabled = p.state == "RUNNING", shape = RoundedCornerShape(14.dp)) {
                        Icon(Icons.Rounded.Pause, null, Modifier.size(20.dp)); Spacer(Modifier.width(8.dp)); Text("Tạm dừng")
                    }
                }
                Button(onStop, Modifier.weight(1f).heightIn(min = 50.dp), shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF3A1520), contentColor = Color(0xFFFECACA))) {
                    Icon(Icons.Rounded.Stop, null, Modifier.size(20.dp)); Spacer(Modifier.width(8.dp)); Text("Dừng in")
                }
            }
        }
    }
}

@Composable
private fun InfoLine(icon: ImageVector, label: String, value: String) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(34.dp).clip(RoundedCornerShape(10.dp)).background(MaterialTheme.colorScheme.surfaceContainerHigh), contentAlignment = Alignment.Center) {
            Icon(icon, null, tint = P2SColors.Accent, modifier = Modifier.size(18.dp))
        }
        Spacer(Modifier.width(10.dp))
        Column {
            Text(label, style = MaterialTheme.typography.bodySmall)
            Text(value, style = MaterialTheme.typography.titleMedium)
        }
    }
}

@Composable
private fun ProblemsCard(p: PrinterStatus) {
    Surface(shape = RoundedCornerShape(20.dp), color = Color(0xFF2A1A10), border = androidx.compose.foundation.BorderStroke(1.dp, Color(0xFF6B3A12))) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Rounded.WarningAmber, null, tint = Color(0xFFFDBA74))
                Spacer(Modifier.width(8.dp))
                Text("Máy in báo ${p.problems.size} vấn đề", style = MaterialTheme.typography.titleSmall, color = Color(0xFFFDBA74))
            }
            p.problems.forEach { x ->
                Column {
                    Text(x.module + if (x.vi.isNotEmpty()) " — gợi ý: ${x.vi}" else "", style = MaterialTheme.typography.bodyMedium)
                    Text(x.en.ifEmpty { "Không có mô tả" }, style = MaterialTheme.typography.bodySmall)
                    Text(x.code, fontSize = 10.sp, color = P2SColors.Muted)
                }
            }
        }
    }
}

@Composable
private fun CameraCard(vm: AppViewModel, ui: UiState) {
    val snap = ui.snapshot
    var auto by remember { mutableStateOf(false) }
    LaunchedEffect(auto) {
        while (auto) { vm.snapshot(); kotlinx.coroutines.delay(30_000) }
    }
    SectionCard(title = "Camera", trailing = {
        snap?.let { Text(SimpleDateFormat("HH:mm:ss", Locale("vi")).format(Date(it.at)), style = MaterialTheme.typography.bodySmall) }
    }) {
        Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).clip(RoundedCornerShape(16.dp)).background(P2SColors.Bg), contentAlignment = Alignment.Center) {
            if (snap != null) AuthImage(vm.api.url("/api/snapshot.jpg?t=${snap.at}"), Modifier.fillMaxSize())
            else Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Icon(Icons.Rounded.Videocam, null, tint = P2SColors.Muted, modifier = Modifier.size(36.dp))
                Text("Chưa có ảnh", style = MaterialTheme.typography.bodySmall)
            }
            if (ui.snapBusy) Box(Modifier.align(Alignment.TopEnd).padding(10.dp).clip(RoundedCornerShape(10.dp)).background(Color(0xAA000000)).padding(horizontal = 10.dp, vertical = 6.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                    Spacer(Modifier.width(6.dp)); Text("Đang chụp", fontSize = 12.sp)
                }
            }
        }
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Button({ vm.snapshot() }, enabled = !ui.snapBusy && ui.device.online, shape = RoundedCornerShape(14.dp)) {
                Icon(Icons.Rounded.PhotoCamera, null, Modifier.size(18.dp)); Spacer(Modifier.width(8.dp)); Text("Chụp ảnh")
            }
            Spacer(Modifier.weight(1f))
            Text("Tự chụp 30 giây", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.width(8.dp))
            Switch(auto, { auto = it })
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ControlsCard(vm: AppViewModel, p: PrinterStatus) {
    SectionCard(title = "Điều khiển") {
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).clickable { vm.command("light") { put("on", !p.light) } }.padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Rounded.Lightbulb, null, tint = if (p.light) P2SColors.Yellow else P2SColors.Muted)
            Spacer(Modifier.width(12.dp))
            Text("Đèn buồng in", Modifier.weight(1f))
            Switch(p.light, { vm.command("light") { put("on", it) } })
        }
        Spacer(Modifier.height(12.dp))
        Text("Tốc độ in", style = MaterialTheme.typography.bodySmall)
        Spacer(Modifier.height(6.dp))
        // 2 x 2 grid instead of a 4-way segmented row: long labels never get cut
        SPEEDS.chunked(2).forEachIndexed { row, pair ->
            Row(Modifier.padding(top = if (row > 0) 8.dp else 0.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                pair.forEachIndexed { j, s ->
                    val level = row * 2 + j + 1
                    val sel = p.speed == level
                    FilterChip(
                        selected = sel, onClick = { vm.command("speed", "Tốc độ: $s") { put("level", level) } },
                        label = { Text(s, Modifier.fillMaxWidth(), textAlign = androidx.compose.ui.text.style.TextAlign.Center) },
                        leadingIcon = if (sel) { { Icon(Icons.Rounded.Check, null, Modifier.size(16.dp)) } } else null,
                        modifier = Modifier.weight(1f).height(44.dp), shape = RoundedCornerShape(12.dp),
                        colors = FilterChipDefaults.filterChipColors(selectedContainerColor = P2SColors.Accent.copy(alpha = 0.18f),
                            selectedLabelColor = P2SColors.Accent, selectedLeadingIconColor = P2SColors.Accent),
                    )
                }
            }
        }
        if (p.fans.size >= 3) {
            Spacer(Modifier.height(14.dp))
            Text("Tốc độ quạt", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(4.dp))
            FanRows(vm, p)
        }
    }
}

@Composable
private fun AdvancedCard(vm: AppViewModel, p: PrinterStatus, ask: (Pending) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val idle = !p.printing
    SectionCard {
        Row(Modifier.fillMaxWidth().clickable { open = !open }, verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Rounded.Tune, null, tint = P2SColors.Accent)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text("Điều khiển nâng cao", style = MaterialTheme.typography.titleMedium)
                Text(if (idle) "Làm nóng, về gốc, nạp / rút nhựa" else "Chỉ dùng được khi máy không in", style = MaterialTheme.typography.bodySmall)
            }
            Icon(if (open) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore, null)
        }
        AnimatedVisibility(open) {
            Column(Modifier.padding(top = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Làm nóng bàn", style = MaterialTheme.typography.bodySmall)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf(55 to "PLA", 70 to "PETG", 90 to "ABS").forEach { (t, n) ->
                        OutlinedButton({ vm.command("preheat", "Đang làm nóng bàn $t°") { put("bed", t); put("nozzle", 0) } }, enabled = idle,
                            modifier = Modifier.weight(1f).heightIn(min = 48.dp), shape = RoundedCornerShape(12.dp), contentPadding = PaddingValues(horizontal = 4.dp, vertical = 6.dp)) {
                            Text("$t°\n$n", fontSize = 12.sp, lineHeight = 14.sp, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
                        }
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton({ vm.command("cooldown", "Đã tắt nhiệt") }, enabled = idle, modifier = Modifier.weight(1f), shape = RoundedCornerShape(12.dp)) {
                        Icon(Icons.Rounded.AcUnit, null, Modifier.size(16.dp)); Spacer(Modifier.width(6.dp)); Text("Tắt nhiệt", fontSize = 13.sp)
                    }
                    OutlinedButton({
                        ask(Pending("Về gốc (G28)?", "Bàn in phải trống, đầu in sẽ dò trục Z ở giữa bàn.", "Về gốc", false, null) { vm.command("home", "Đang về gốc") })
                    }, enabled = idle, modifier = Modifier.weight(1f), shape = RoundedCornerShape(12.dp)) {
                        Icon(Icons.Rounded.Home, null, Modifier.size(16.dp)); Spacer(Modifier.width(6.dp)); Text("Về gốc", fontSize = 13.sp)
                    }
                }
                Text("Nạp / rút nhựa", style = MaterialTheme.typography.bodySmall)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    p.trays.filter { it.present }.take(4).forEach { t ->
                        OutlinedButton({
                            ask(Pending("Nạp nhựa ${t.label}?", "Nạp ${t.type} từ khay ${t.label} vào đầu in.", "Nạp", false, null) {
                                vm.command("load", "Đã gửi lệnh nạp nhựa") { put("tray", t.idx); put("confirm", true) }
                            })
                        }, enabled = idle, modifier = Modifier.weight(1f), shape = RoundedCornerShape(12.dp), contentPadding = PaddingValues(2.dp)) {
                            Box(Modifier.size(10.dp).clip(RoundedCornerShape(5.dp)).background(parseHex(t.color)))
                            Spacer(Modifier.width(4.dp)); Text(t.label, fontSize = 11.sp)
                        }
                    }
                }
                OutlinedButton({
                    ask(Pending("Rút nhựa?", "Rút nhựa đang nạp khỏi đầu in về AMS.", "Rút nhựa", false, null) {
                        vm.command("unload", "Đã gửi lệnh rút nhựa") { put("confirm", true) }
                    })
                }, enabled = idle, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp)) {
                    Icon(Icons.Rounded.Eject, null, Modifier.size(16.dp)); Spacer(Modifier.width(6.dp)); Text("Rút nhựa khỏi đầu in")
                }
            }
        }
    }
}
