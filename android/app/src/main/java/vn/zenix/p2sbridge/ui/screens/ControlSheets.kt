package vn.zenix.p2sbridge.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import vn.zenix.p2sbridge.data.PrinterStatus
import vn.zenix.p2sbridge.ui.AppViewModel
import vn.zenix.p2sbridge.ui.components.P2SIcons
import vn.zenix.p2sbridge.ui.theme.P2SColors

/** What a temperature sheet controls: server `temp` target, limits and quick presets. */
enum class Heater(val target: String, val title: String, val max: Int, val step: Int, val presets: List<Pair<String, Int>>) {
    NOZZLE("nozzle", "Nhiệt độ đầu phun", 300, 5,
        listOf("PLA" to 220, "PETG" to 250, "TPU" to 230, "ABS" to 260, "ASA" to 260, "PA/PC" to 280)),
    BED("bed", "Nhiệt độ bàn PEI", 110, 5,
        listOf("PLA" to 55, "PETG" to 70, "TPU" to 35, "ABS" to 90, "ASA" to 90, "PA/PC" to 100)),
}

/** Bottom sheet to set the nozzle or bed target, like tapping the temperature in Bambu Studio. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TempSheet(vm: AppViewModel, h: Heater, p: PrinterStatus, onClose: () -> Unit) {
    val cur = if (h == Heater.NOZZLE) p.noz else p.bed
    val tgt = (if (h == Heater.NOZZLE) p.nozT else p.bedT).toInt()
    var v by remember { mutableIntStateOf(if (tgt > 0) tgt else h.presets[0].second) }
    val icon = if (h == Heater.NOZZLE) P2SIcons.Nozzle else P2SIcons.Bed
    fun send(t: Int) {
        vm.command("temp", if (t == 0) "Đã tắt nhiệt ${if (h == Heater.NOZZLE) "đầu phun" else "bàn"}" else "Đã đặt ${t}°C") {
            put("target", h.target); put("value", t)
        }
        onClose()
    }
    ModalBottomSheet(onDismissRequest = onClose, containerColor = MaterialTheme.colorScheme.surfaceContainer) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 28.dp)) {
            SheetTitle(icon, h.title, P2SColors.Orange)
            Text("Hiện tại ${cur.toInt()}°C · mục tiêu ${if (tgt > 0) "$tgt°C" else "tắt"}", style = MaterialTheme.typography.bodySmall)
            if (p.printing) PrintingNote("Đang in: G-code của file có thể đặt lại nhiệt độ ở các lớp sau.")
            Spacer(Modifier.height(18.dp))
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                FilledTonalIconButton({ v = (v - h.step).coerceAtLeast(0) }, Modifier.size(52.dp)) { Icon(Icons.Rounded.Remove, "Giảm") }
                Text("$v°C", Modifier.width(150.dp), fontSize = 40.sp, fontWeight = FontWeight.ExtraBold, textAlign = TextAlign.Center,
                    color = if (v > 0) P2SColors.Orange else P2SColors.Muted)
                FilledTonalIconButton({ v = (v + h.step).coerceAtMost(h.max) }, Modifier.size(52.dp)) { Icon(Icons.Rounded.Add, "Tăng") }
            }
            Slider(v.toFloat(), { v = (it / h.step).toInt() * h.step }, valueRange = 0f..h.max.toFloat())
            Text("Tối đa ${h.max}°C", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(12.dp))
            Text("Chọn nhanh theo loại nhựa", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(6.dp))
            h.presets.chunked(3).forEach { row ->
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(bottom = 8.dp)) {
                    row.forEach { (n, t) ->
                        FilterChip(v == t, { v = t }, { Text("$n\n$t°", fontSize = 12.sp, lineHeight = 14.sp) }, Modifier.weight(1f))
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedButton({ send(0) }, Modifier.weight(1f).heightIn(min = 52.dp), shape = RoundedCornerShape(14.dp)) {
                    Icon(Icons.Rounded.AcUnit, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Tắt nhiệt")
                }
                Button({ send(v) }, Modifier.weight(1f).heightIn(min = 52.dp), shape = RoundedCornerShape(14.dp)) {
                    Icon(Icons.Rounded.Check, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Đặt $v°C")
                }
            }
        }
    }
}

/**
 * The P2S has no chamber heater (Bambu Studio shows the chamber temperature read-only):
 * the chamber is kept warm by the bed and cooled by the chamber / exhaust fan, which is what this sheet controls.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChamberSheet(vm: AppViewModel, p: PrinterStatus, onClose: () -> Unit) {
    ModalBottomSheet(onDismissRequest = onClose, containerColor = MaterialTheme.colorScheme.surfaceContainer) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 28.dp)) {
            SheetTitle(P2SIcons.Chamber, "Buồng in", P2SColors.Accent)
            Text("${p.cham.toInt()}°C", fontSize = 40.sp, fontWeight = FontWeight.ExtraBold)
            Text("P2S không có bộ sưởi buồng: buồng được làm ấm bằng bàn nhiệt (đóng cửa, tắt quạt buồng) " +
                "và làm mát bằng quạt buồng. Với ABS/ASA hãy để quạt buồng thấp; với PLA mở cửa hoặc tăng quạt buồng.",
                style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(16.dp))
            FanRows(vm, p, only = 3)
            Spacer(Modifier.height(10.dp))
            OutlinedButton({ vm.command("temp", "Đang làm nóng bàn 90°C") { put("target", "bed"); put("value", 90) }; onClose() },
                Modifier.fillMaxWidth(), enabled = !p.printing, shape = RoundedCornerShape(14.dp)) {
                Icon(P2SIcons.Bed, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Sưởi buồng bằng bàn nhiệt 90°C")
            }
        }
    }
}

private val FANS = listOf(Triple(1, "Quạt làm mát", "Thổi vào vật in"), Triple(2, "Quạt phụ", "Quạt bên hông buồng"), Triple(3, "Quạt buồng", "Hút khí ra ngoài"))

/** One slider per fan (10 % steps like Bambu Studio). [only] shows a single fan (1..3). */
@Composable
fun FanRows(vm: AppViewModel, p: PrinterStatus, only: Int = 0) {
    if (p.fans.size < 3) { Text("Chưa có dữ liệu quạt", style = MaterialTheme.typography.bodySmall); return }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        FANS.filter { only == 0 || it.first == only }.forEach { (id, name, hint) ->
            FanRow(name, hint, p.fans[id - 1]) { pct -> vm.command("fan") { put("fan", id); put("pct", pct) } }
        }
    }
}

@Composable
private fun FanRow(name: String, hint: String, pct: Int, onSet: (Int) -> Unit) {
    var v by remember { mutableFloatStateOf(pct.toFloat()) }
    var dragging by remember { mutableStateOf(false) }
    var sentAt by remember { mutableLongStateOf(0L) }
    val latest by rememberUpdatedState(pct)
    // follow the printer, but not while dragging or right after a change (the report lags a few seconds)
    LaunchedEffect(pct) { if (!dragging && System.currentTimeMillis() - sentAt > 8000) v = pct.toFloat() }
    LaunchedEffect(sentAt) { if (sentAt > 0) { delay(8000); if (!dragging) v = latest.toFloat() } }
    fun set(x: Int) { v = x.toFloat(); sentAt = System.currentTimeMillis(); onSet(x) }
    Column {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(P2SIcons.Fan, null, tint = if (v > 0) P2SColors.Accent else P2SColors.Muted, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
            Column(Modifier.weight(1f)) {
                Text(name, style = MaterialTheme.typography.bodyMedium)
                Text(hint, style = MaterialTheme.typography.bodySmall)
            }
            Text("${v.toInt()}%", style = MaterialTheme.typography.titleMedium, color = if (v > 0) P2SColors.Accent else P2SColors.Muted)
            Spacer(Modifier.width(6.dp))
            TextButton({ set(if (v > 0) 0 else 100) }, contentPadding = PaddingValues(horizontal = 8.dp)) { Text(if (v > 0) "Tắt" else "Max", fontSize = 12.sp) }
        }
        Slider(v, { dragging = true; v = it }, valueRange = 0f..100f, steps = 9,
            onValueChangeFinished = { dragging = false; set(Math.round(v / 10) * 10) })
    }
}

@Composable
private fun SheetTitle(icon: ImageVector, title: String, tint: Color) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(bottom = 4.dp)) {
        Icon(icon, null, tint = tint)
        Spacer(Modifier.width(8.dp))
        Text(title, style = MaterialTheme.typography.titleLarge)
    }
}

@Composable
private fun PrintingNote(text: String) {
    Row(Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Rounded.Info, null, tint = P2SColors.Yellow, modifier = Modifier.size(16.dp))
        Spacer(Modifier.width(6.dp))
        Text(text, style = MaterialTheme.typography.bodySmall, color = P2SColors.Yellow)
    }
}
