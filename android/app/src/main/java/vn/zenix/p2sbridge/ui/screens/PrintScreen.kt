package vn.zenix.p2sbridge.ui.screens

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import vn.zenix.p2sbridge.data.*
import vn.zenix.p2sbridge.ui.AppViewModel
import vn.zenix.p2sbridge.ui.HARVEST_MATERIALS
import vn.zenix.p2sbridge.ui.HarvestCheck
import vn.zenix.p2sbridge.ui.harvestMaterialOk
import vn.zenix.p2sbridge.ui.PrintOptions
import vn.zenix.p2sbridge.ui.UiState
import vn.zenix.p2sbridge.ui.components.*
import vn.zenix.p2sbridge.ui.theme.P2SColors
import kotlin.math.sqrt

private enum class Source(val label: String, val icon: ImageVector) {
    Phone("Điện thoại", Icons.Rounded.Smartphone),
    Server("Server", Icons.Rounded.Cloud),
    Printer("Máy in", P2SIcons.Printer),
}

@Composable
private fun accentSegColors() = SegmentedButtonDefaults.colors(
    activeContainerColor = P2SColors.Accent.copy(alpha = 0.18f), activeContentColor = P2SColors.Accent, activeBorderColor = P2SColors.Accent.copy(alpha = 0.5f),
)

// ================================================================== "In file" tab
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PrintScreen(vm: AppViewModel, ui: UiState, onPrintSd: (String) -> Unit) {
    var source by rememberSaveable { mutableStateOf(Source.Phone) }
    Column(Modifier.fillMaxSize()) {
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            Source.entries.forEachIndexed { i, s ->
                SegmentedButton(source == s, { source = s }, SegmentedButtonDefaults.itemShape(i, Source.entries.size), colors = accentSegColors(),
                    icon = { Icon(s.icon, null, Modifier.size(18.dp)) }) { Text(s.label, maxLines = 1, fontSize = 13.sp) }
            }
        }
        when (source) {
            Source.Phone -> PhoneSource(vm, ui)
            Source.Server -> ServerSource(vm, ui)
            Source.Printer -> PrinterSource(vm, ui, onPrintSd)
        }
    }
}

@Composable
private fun PhoneSource(vm: AppViewModel, ui: UiState) {
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> uri?.let { vm.upload(it) } }
    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item {
            SectionCard {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(48.dp).clip(RoundedCornerShape(14.dp)).background(P2SColors.Accent.copy(alpha = 0.15f)), contentAlignment = Alignment.Center) {
                        Icon(P2SIcons.Upload3mf, null, tint = P2SColors.Accent)
                    }
                    Spacer(Modifier.width(14.dp))
                    Column(Modifier.weight(1f)) {
                        Text("Chọn file .3mf trên điện thoại", style = MaterialTheme.typography.titleMedium)
                        Text("File đã slice trong Bambu Studio / OrcaSlicer. Có thể chia sẻ file từ Zalo, Drive… vào app.", style = MaterialTheme.typography.bodySmall)
                    }
                }
                Spacer(Modifier.height(14.dp))
                val up = ui.upload
                if (up != null) {
                    Text(ui.uploadName, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Spacer(Modifier.height(8.dp))
                    LinearProgressIndicator({ up }, Modifier.fillMaxWidth().height(8.dp).clip(RoundedCornerShape(4.dp)))
                    Text("Đang tải lên server ${(up * 100).toInt()}%", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 6.dp))
                } else Button({ picker.launch(arrayOf("*/*")) }, Modifier.fillMaxWidth().heightIn(min = 50.dp), shape = RoundedCornerShape(14.dp)) {
                    Icon(Icons.Rounded.FileOpen, null); Spacer(Modifier.width(8.dp)); Text("Chọn file")
                }
            }
        }
        jobsItem(ui, vm)
        item { Spacer(Modifier.height(8.dp)) }
    }
}

private fun androidx.compose.foundation.lazy.LazyListScope.jobsItem(ui: UiState, vm: AppViewModel) {
    val active = ui.jobs.filter { it.type in setOf("upload", "ota", "slice") && (it.status == "running" || System.currentTimeMillis() - it.updatedAt < 120_000) }.take(3)
    if (active.isNotEmpty()) item {
        SectionCard(title = "Tiến trình") { active.forEach { j -> JobRow(j) { vm.cancelJob(j) } } }
    }
}

@Composable
private fun ServerSource(vm: AppViewModel, ui: UiState) {
    var delFile by remember { mutableStateOf<ServerFile?>(null) }
    delFile?.let { f -> ConfirmDialog("Xoá file khỏi server?", f.name, "Xoá", danger = true, onDismiss = { delFile = null }) { vm.deleteServerFile(f) } }
    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        jobsItem(ui, vm)
        if (ui.files.isEmpty()) item { EmptyHint(Icons.Rounded.CloudOff, "Chưa có file nào trên server") }
        items(ui.files, key = { it.id }) { f ->
            FileRow(
                thumb = f.thumbs.firstOrNull()?.let { vm.api.url("/api/files/${f.id}/thumb/$it") },
                title = f.name, sub = fmtMb(f.size) + " · " + when {
                    f.kind == "model" -> "mô hình, cần slice"
                    f.needsSlice -> "chưa slice"
                    else -> "${f.plates.count { it.sliced }} plate đã slice"
                },
                onClick = { vm.openFile.value = f }, onDelete = { delFile = f },
            )
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}

private val PRINT_DIRS = listOf("/", "/cache")
private val PRINT_EXT = Regex("\\.(3mf|gcode)$", RegexOption.IGNORE_CASE)
private val MONTHS = listOf("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")

/** sortable key for an FTP LIST date: "Nov 26 16:07" (this year) or "Nov 26 2025" */
private fun ftpDate(s: String): Long {
    val p = s.trim().split(Regex("\\s+"))
    if (p.size < 3) return 0
    val mon = MONTHS.indexOf(p[0]).coerceAtLeast(0)
    val day = p[1].toIntOrNull() ?: 0
    val cal = java.util.Calendar.getInstance()
    val (year, hm) = if (':' in p[2]) cal.get(java.util.Calendar.YEAR) to (p[2].substringBefore(':').toInt() * 60 + p[2].substringAfter(':').toInt())
                     else (p[2].toIntOrNull() ?: 0) to 0
    var key = ((year * 12L + mon) * 31 + day) * 1440 + hm
    // "this year" dates in the future belong to last year
    val now = ((cal.get(java.util.Calendar.YEAR) * 12L + cal.get(java.util.Calendar.MONTH)) * 31 + cal.get(java.util.Calendar.DAY_OF_MONTH) + 1) * 1440
    if (':' in p[2] && key > now) key -= 12L * 31 * 1440
    return key
}

@Composable
private fun PrinterSource(vm: AppViewModel, ui: UiState, onPrintSd: (String) -> Unit) {
    // Print files only: the USB root plus the printer's "cache" folder, newest first.
    // Folders (export logs, ipcam, timelapse, System Volume Information) and other files are hidden.
    var del by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { PRINT_DIRS.filter { ui.printerFiles[it] == null }.takeIf { it.isNotEmpty() }?.let { vm.listPrinter(it) } }
    del?.let { path -> ConfirmDialog("Xoá khỏi máy in?", path.substringAfterLast('/'), "Xoá", danger = true, onDismiss = { del = null }) { vm.deletePrinterFile(path) } }
    val files = PRINT_DIRS.flatMap { d -> (ui.printerFiles[d] ?: emptyList()).filter { !it.dir && PRINT_EXT.containsMatchIn(it.name) }.map { d to it } }
        .sortedByDescending { ftpDate(it.second.date) }

    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(40.dp).clip(RoundedCornerShape(12.dp)).background(P2SColors.Accent.copy(alpha = 0.15f)), contentAlignment = Alignment.Center) {
                    Icon(Icons.Rounded.Usb, null, tint = P2SColors.Accent)
                }
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text("USB máy in", style = MaterialTheme.typography.titleMedium)
                    Text(if (files.isNotEmpty()) "${files.size} file in · ${fmtMb(files.sumOf { it.second.size })}" else "File in sẵn trong máy", style = MaterialTheme.typography.bodySmall)
                }
                FilledTonalIconButton({ vm.listPrinter(PRINT_DIRS) }, enabled = !ui.loadingFiles) {
                    if (ui.loadingFiles) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp) else Icon(Icons.Rounded.Refresh, "Tải lại")
                }
            }
        }
        if (files.isEmpty() && !ui.loadingFiles) item { EmptyHint(Icons.Rounded.Usb, "Không có file in trên USB") }
        items(files, key = { it.first + "/" + it.second.name }) { (dir, f) ->
            val path = (if (dir == "/") "/" else "$dir/") + f.name
            val pm = ui.pmeta[path]
            val is3mf = f.name.lowercase().endsWith(".3mf")
            FileRow(
                thumb = pm?.thumbs?.firstOrNull()?.let { vm.printerThumb(path, it) },
                title = f.name.replace(Regex("(\\.gcode)?\\.3mf$", RegexOption.IGNORE_CASE), ""),
                sub = listOfNotNull(
                    fmtMb(f.size),
                    pm?.plates?.firstOrNull()?.let { p -> listOfNotNull(p.prediction.takeIf { it > 0 }?.let { fmtMin(it / 60) }, p.weight.takeIf { it > 0 }?.let { "${it.toInt()}g" }).joinToString(" · ").ifEmpty { null } },
                    f.date,
                    if (dir != "/") "cache" else null,
                ).joinToString(" · "),
                onClick = if (is3mf) ({ onPrintSd(path) }) else null,
                onDelete = { del = path },
            )
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}

@Composable
private fun FileRow(thumb: String?, title: String, sub: String, onClick: (() -> Unit)?, onDelete: () -> Unit, placeholder: ImageVector = P2SIcons.Upload3mf) {
    Surface(shape = RoundedCornerShape(18.dp), color = MaterialTheme.colorScheme.surfaceContainer,
        modifier = if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier) {
        Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(56.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceContainerHigh), contentAlignment = Alignment.Center) {
                if (thumb != null) AuthImage(thumb, Modifier.fillMaxSize(), ContentScale.Fit) else Icon(placeholder, null, tint = P2SColors.Muted)
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(sub, style = MaterialTheme.typography.bodySmall)
            }
            if (onClick != null) FilledTonalIconButton(onClick) { Icon(Icons.Rounded.PlayArrow, "In") }
            IconButton(onDelete) { Icon(Icons.Rounded.DeleteOutline, "Xoá", tint = P2SColors.Muted) }
        }
    }
}

@Composable
private fun JobRow(j: Job, onCancel: () -> Unit) {
    val (label, color) = when (j.status) {
        "running" -> "Đang chạy" to P2SColors.Accent
        "done" -> "Xong" to P2SColors.Green
        "error" -> "Lỗi" to P2SColors.Red
        else -> "Chờ" to P2SColors.Muted
    }
    Column(Modifier.padding(vertical = 6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(j.title, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.width(8.dp))
            Pill(label, color)
            if (j.status == "running") IconButton(onCancel, Modifier.size(36.dp)) { Icon(Icons.Rounded.Close, "Huỷ", Modifier.size(18.dp)) }
        }
        if (j.status == "running" && j.size > 0) {
            Spacer(Modifier.height(6.dp))
            LinearProgressIndicator({ j.done.toFloat() / j.size }, Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)))
            Text("${(j.done * 100 / j.size)}% · ${fmtMb(j.done)} / ${fmtMb(j.size)}" + if (j.speed > 0) " · ${j.speed / 1024} KB/s" else "",
                style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 4.dp))
        }
        val sub = listOf(j.phase, j.err).filter { it.isNotEmpty() }.joinToString(" · ")
        if (sub.isNotEmpty()) Text(sub, style = MaterialTheme.typography.bodySmall, color = if (j.status == "error") P2SColors.Red else P2SColors.Muted)
    }
}

// ================================================================== "Hàng đợi" tab
@Composable
fun QueueScreen(vm: AppViewModel, ui: UiState) {
    val q = ui.queue
    var confirmGo by remember { mutableStateOf(false) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(q.autoAt) { while (q.autoAt > 0) { now = System.currentTimeMillis(); delay(1000) } }
    if (confirmGo) ConfirmDialog("In file kế tiếp?", "Bàn in đã sạch và sẵn sàng cho file tiếp theo?", "In tiếp", onDismiss = { confirmGo = false }) { vm.queueGo() }

    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item {
            SectionCard {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Rounded.QueuePlayNext, null, tint = P2SColors.Accent)
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(if (q.paused) "Hàng đợi đang tạm dừng" else "Hàng đợi đang chạy", style = MaterialTheme.typography.titleMedium)
                        Text("In xong một file, máy chờ xác nhận đã dọn bàn (hoặc tự gạt sản phẩm) rồi in file kế tiếp.", style = MaterialTheme.typography.bodySmall)
                    }
                    Switch(!q.paused, { vm.queuePause(!it) })
                }
                if (q.autoAt > now && !q.paused) {
                    Spacer(Modifier.height(12.dp))
                    Surface(shape = RoundedCornerShape(14.dp), color = P2SColors.Accent.copy(alpha = 0.12f)) {
                        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                            Icon(P2SIcons.Sweep, null, tint = P2SColors.Accent)
                            Spacer(Modifier.width(10.dp))
                            Text("Đã gạt sản phẩm. In tiếp sau ${(q.autoAt - now) / 1000} giây", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                            TextButton({ vm.queuePause(true) }) { Text("Dừng") }
                        }
                    }
                }
                if (q.waitingClear && q.items.isNotEmpty()) {
                    Spacer(Modifier.height(12.dp))
                    Button({ confirmGo = true }, Modifier.fillMaxWidth().heightIn(min = 50.dp), shape = RoundedCornerShape(14.dp)) {
                        Icon(Icons.Rounded.CheckCircle, null); Spacer(Modifier.width(8.dp)); Text("Đã dọn bàn — in file kế tiếp", textAlign = TextAlign.Center)
                    }
                }
            }
        }
        if (q.items.isEmpty()) item { EmptyHint(Icons.Rounded.PlaylistAdd, "Hàng đợi trống. Mở một file ở tab In file rồi chọn \"Hàng đợi\".") }
        items(q.items, key = { it.id }) { x ->
            val i = q.items.indexOf(x)
            val thumb = if (x.source == "printer") ui.pmeta[x.path]?.thumbs?.let { t -> (if (x.plate in t) x.plate else t.firstOrNull())?.let { vm.printerThumb(x.path, it) } }
                        else ui.files.find { it.id == x.fileId }?.let { f -> (if (x.plate in f.thumbs) x.plate else f.thumbs.firstOrNull())?.let { vm.api.url("/api/files/${f.id}/thumb/$it") } }
            Surface(shape = RoundedCornerShape(18.dp), color = MaterialTheme.colorScheme.surfaceContainer) {
                Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("${i + 1}", style = MaterialTheme.typography.titleMedium, color = P2SColors.Muted, modifier = Modifier.width(24.dp), textAlign = TextAlign.Center)
                    Box(Modifier.size(52.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceContainerHigh), contentAlignment = Alignment.Center) {
                        if (thumb != null) AuthImage(thumb, Modifier.fillMaxSize(), ContentScale.Fit) else Icon(P2SIcons.Upload3mf, null, tint = P2SColors.Muted)
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(x.name, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Icon(if (x.source == "printer") P2SIcons.Printer else Icons.Rounded.Cloud, null, Modifier.size(13.dp), tint = P2SColors.Muted)
                            Spacer(Modifier.width(4.dp))
                            Text("plate ${x.plate}", style = MaterialTheme.typography.bodySmall)
                            if (x.harvestOk != null) {
                                Spacer(Modifier.width(8.dp))
                                Icon(if (x.harvestOk) P2SIcons.Sweep else Icons.Rounded.PanTool, null, Modifier.size(13.dp), tint = if (x.harvestOk) P2SColors.Green else P2SColors.Muted)
                                Spacer(Modifier.width(3.dp))
                                Text(if (x.harvestOk) "tự gạt" else "dọn tay", style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                    if (i > 0) IconButton({ vm.queueUp(x.id) }, Modifier.size(40.dp)) { Icon(Icons.Rounded.ArrowUpward, "Lên", Modifier.size(18.dp)) }
                    IconButton({ vm.queueRemove(x.id) }, Modifier.size(40.dp)) { Icon(Icons.Rounded.Close, "Xoá", Modifier.size(18.dp)) }
                }
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}

// ================================================================== print sheet (all sources)
fun autoMapping(fil: List<Filament>, trays: List<Tray>): List<Int> {
    val ts = trays.filter { it.present }
    fun rgb(c: String): Triple<Int, Int, Int> = runCatching {
        val h = c.removePrefix("#").take(6); Triple(h.substring(0, 2).toInt(16), h.substring(2, 4).toInt(16), h.substring(4, 6).toInt(16))
    }.getOrDefault(Triple(0, 0, 0))
    fun dist(a: String, b: String): Double { val x = rgb(a); val y = rgb(b)
        return sqrt(((x.first - y.first) * (x.first - y.first) + (x.second - y.second) * (x.second - y.second) + (x.third - y.third) * (x.third - y.third)).toDouble()) }
    return fil.map { f ->
        val same = ts.filter { it.type.equals(f.type, true) }
        (same.ifEmpty { ts }).minByOrNull { dist(it.color, f.color) }?.idx ?: -1
    }
}

private val FIL_DEFAULT = mapOf("PLA" to "Bambu PLA Basic", "PETG" to "Bambu PETG HF", "ABS" to "Bambu ABS", "ASA" to "Bambu ASA", "TPU" to "Bambu TPU", "PC" to "Bambu PC")

/** Slice a model / unsliced project with Bambu Studio on the server. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SliceSheet(vm: AppViewModel, ui: UiState, file: ServerFile, onClose: () -> Unit) {
    val nozzle = ui.status?.nozzle?.takeIf { it > 0 }?.let { "%.1f".format(java.util.Locale.US, it) } ?: "0.4"
    var profiles by remember { mutableStateOf<SlicerProfiles?>(null) }
    var error by remember { mutableStateOf("") }
    var process by remember { mutableStateOf("") }
    var filament by remember { mutableStateOf("") }
    var support by remember { mutableStateOf(false) }
    var project by remember { mutableStateOf(false) }
    var hv by remember { mutableStateOf(ui.harvestReady) }
    val hvMaterial = filament.isEmpty() || harvestMaterialOk(filament.removePrefix("Bambu ").removePrefix("Generic ").trim())
    LaunchedEffect(nozzle) {
        runCatching { vm.slicerProfiles(nozzle) }.onSuccess { p ->
            profiles = p
            process = p.processes.firstOrNull { it.startsWith("0.20mm Standard") } ?: p.processes.firstOrNull().orEmpty()
            val st = ui.status
            val type = (st?.trays?.firstOrNull { it.present && it.idx == st.trayNow } ?: st?.trays?.firstOrNull { it.present })?.type ?: "PLA"
            val want = FIL_DEFAULT[type.uppercase().split('-', ' ').first()] ?: "Bambu PLA Basic"
            filament = p.filaments.firstOrNull { it.startsWith("$want @") } ?: p.filaments.firstOrNull().orEmpty()
        }.onFailure { error = it.message ?: "Không tải được profile" }
    }
    ModalBottomSheet(onDismissRequest = onClose, containerColor = MaterialTheme.colorScheme.surfaceContainer) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 28.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(P2SIcons.Layers, null, tint = P2SColors.Accent, modifier = Modifier.size(20.dp))
                Spacer(Modifier.width(8.dp))
                Text("Slice trên server", style = MaterialTheme.typography.titleLarge)
            }
            Text(file.name + " · " + fmtMb(file.size), style = MaterialTheme.typography.bodySmall, maxLines = 3)
            Spacer(Modifier.height(14.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(96.dp).clip(RoundedCornerShape(16.dp)).background(MaterialTheme.colorScheme.surfaceContainerLow), contentAlignment = Alignment.Center) {
                    if (file.thumbs.isNotEmpty()) AuthImage(vm.api.url("/api/files/${file.id}/thumb/${file.thumbs.first()}"), Modifier.fillMaxSize().padding(6.dp), ContentScale.Fit)
                    else Icon(P2SIcons.Upload3mf, null, tint = P2SColors.Muted)
                }
                Spacer(Modifier.width(14.dp))
                Text(if (file.kind == "model") "Mô hình sẽ được tự xoay, xếp lên bàn và slice bằng Bambu Studio với profile chính hãng của P2S."
                     else "File này chưa có G-code. Slice lại trên server để in được.", style = MaterialTheme.typography.bodySmall)
            }
            Spacer(Modifier.height(16.dp))
            val p = profiles
            when {
                error.isNotEmpty() -> Text(error, color = P2SColors.Red, style = MaterialTheme.typography.bodyMedium)
                p == null -> Row(verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp); Spacer(Modifier.width(8.dp))
                    Text("Đang tải profile…", style = MaterialTheme.typography.bodySmall)
                }
                else -> {
                    PickRow(Icons.Rounded.Tune, "Đầu phun", "$nozzle mm", emptyList()) {}
                    PickRow(P2SIcons.Layers, "Chất lượng", process.removeSuffix(" @BBL P2S").substringBefore(" @BBL"), p.processes) { process = it }
                    PickRow(P2SIcons.Spool, "Loại nhựa", filament.substringBefore(" @BBL"), p.filaments) { filament = it }
                    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.Park, null, tint = P2SColors.Muted, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.width(12.dp))
                        Text("Tạo support (dạng cây)", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                        Switch(support, { support = it })
                    }
                    if (file.name.lowercase().endsWith(".3mf")) Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.Inventory2, null, tint = P2SColors.Muted, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.width(12.dp))
                        Text("Giữ cài đặt có sẵn trong file", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                        Switch(project, { project = it })
                    }
                    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(P2SIcons.Sweep, null, tint = P2SColors.Muted, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.width(12.dp))
                        Text("Tự gạt vật khi in xong", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                        Switch(hv && ui.harvestReady && hvMaterial, { hv = it }, enabled = ui.harvestReady && hvMaterial)
                    }
                    Text(when {
                        !ui.harvestReady -> "Chưa thiết lập: Cài đặt → Gạt vật khi in xong."
                        !hvMaterial -> "Nhựa này bám chặt PEI, không tự gạt (chỉ ${HARVEST_MATERIALS.joinToString(", ")})."
                        hv -> "Slice xong sẽ tạo thêm bản _harvest có sẵn quy trình gạt, in được cả khi chép vào USB."
                        else -> "Tắt: dọn bàn bằng tay sau khi in."
                    }, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(start = 32.dp))
                    AiAdviceBlock(vm, ui, file.id, null, 1, filament.ifEmpty { null }, "Gợi ý chất lượng & support") { a ->
                        if (profiles?.processes?.contains(a.sliceProcess) == true) process = a.sliceProcess
                        support = a.sliceSupport
                    }
                    Spacer(Modifier.height(18.dp))
                    Button({ vm.slice(file, nozzle, process, filament, support, project, hv && ui.harvestReady && hvMaterial); onClose() },
                        Modifier.fillMaxWidth().heightIn(min = 54.dp), shape = RoundedCornerShape(14.dp), enabled = process.isNotEmpty() && filament.isNotEmpty()) {
                        Icon(P2SIcons.Layers, null); Spacer(Modifier.width(8.dp)); Text("Slice")
                    }
                    Text("Slice xong, file mới tự mở để in hoặc thêm vào hàng đợi.", style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(top = 8.dp))
                }
            }
        }
    }
}

@Composable
private fun PickRow(icon: ImageVector, label: String, value: String, options: List<String>, onPick: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).clickable(enabled = options.isNotEmpty()) { open = true }.padding(vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Icon(icon, null, tint = P2SColors.Muted, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(12.dp))
            Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            Text(value, style = MaterialTheme.typography.bodyMedium, color = P2SColors.Accent, maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 200.dp))
            if (options.isNotEmpty()) Icon(Icons.Rounded.ExpandMore, null, tint = P2SColors.Muted)
        }
        DropdownMenu(open, { open = false }, Modifier.heightIn(max = 360.dp)) {
            options.forEach { o -> DropdownMenuItem(text = { Text(o.substringBefore(" @BBL")) }, onClick = { onPick(o); open = false }) }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PrintSheet(vm: AppViewModel, ui: UiState, file: ServerFile?, sdPath: String?, onClose: () -> Unit) {
    if (file != null && file.needsSlice) { SliceSheet(vm, ui, file, onClose); return }
    val name = file?.name ?: sdPath?.substringAfterLast('/') ?: return
    if (sdPath != null) LaunchedEffect(sdPath) { if (ui.pmeta[sdPath] == null) vm.requestMeta(sdPath) }
    val pm = sdPath?.let { ui.pmeta[it] }
    val plates = file?.plates ?: pm?.plates ?: emptyList()
    val thumbs = file?.thumbs ?: pm?.thumbs ?: emptyList()
    fun thumbUrl(p: Int) = if (file != null) vm.api.url("/api/files/${file.id}/thumb/$p") else vm.printerThumb(sdPath!!, p)
    val sliced = plates.filter { it.sliced }
    var plate by remember(plates.size) { mutableIntStateOf(sliced.firstOrNull()?.index ?: 1) }
    var plateText by remember { mutableStateOf("1") }
    val trays = ui.status?.trays?.filter { it.present } ?: emptyList()
    val fil = plates.find { it.index == plate }?.filaments ?: emptyList()
    var mapping by remember(plate, fil.size) { mutableStateOf(autoMapping(fil, trays)) }
    var useAms by remember { mutableStateOf(trays.isNotEmpty()) }
    var level by remember { mutableStateOf(ui.bedLevelingDefault) }
    var timelapse by remember { mutableStateOf(false) }
    var flow by remember { mutableStateOf(false) }
    var vib by remember { mutableStateOf(false) }
    var hv by remember { mutableStateOf(false) }
    // server files: ask the server (material, height, position); USB files: material only until downloaded
    var check by remember(plate) { mutableStateOf<HarvestCheck?>(null) }
    val hvName = Regex("""_harvest(\.gcode)?\.3mf$""", RegexOption.IGNORE_CASE).containsMatchIn(name)
    val mats = fil.map { it.type }.filter { it.isNotBlank() }.distinct()
    val badMat = mats.filterNot { harvestMaterialOk(it) }
    if (file != null && ui.harvestReady) LaunchedEffect(file.id, plate) {
        runCatching { vm.harvestCheck(file, plate) }.onSuccess { check = it; hv = it.ok }
    }
    if (file == null && ui.harvestReady) LaunchedEffect(sdPath, plate, mats) { hv = hvName || (mats.isNotEmpty() && badMat.isEmpty()) }
    val hvAllowed = ui.harvestReady && when {
        file != null -> check?.ok == true
        else -> badMat.isEmpty()
    }

    fun options(): PrintOptions {
        val full = if (fil.isNotEmpty()) MutableList(fil.maxOf { it.id }) { -1 }.also { m -> fil.forEachIndexed { i, f -> m[f.id - 1] = mapping.getOrElse(i) { -1 } } }
                   else listOfNotNull(trays.firstOrNull()?.idx)
        return PrintOptions(useAms, full, level, timelapse, flow, vib, hv && hvAllowed)
    }
    fun plateNo() = if (plates.isEmpty()) plateText.toIntOrNull() ?: 1 else plate

    ModalBottomSheet(onDismissRequest = onClose, containerColor = MaterialTheme.colorScheme.surfaceContainer) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 28.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(if (file != null) Icons.Rounded.Cloud else P2SIcons.Printer, null, tint = P2SColors.Accent, modifier = Modifier.size(20.dp))
                Spacer(Modifier.width(8.dp))
                Text(if (file != null) "File trên server" else "File trong máy in", style = MaterialTheme.typography.titleLarge)
            }
            Text(name + (file?.let { " · " + fmtMb(it.size) } ?: ""), style = MaterialTheme.typography.bodySmall, maxLines = 3)
            if (sdPath != null && pm == null) {
                Row(Modifier.padding(top = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp); Spacer(Modifier.width(8.dp))
                    Text("Đang đọc thông tin plate từ máy in…", style = MaterialTheme.typography.bodySmall)
                }
            }
            if (plates.isNotEmpty() && sliced.isEmpty()) {
                Spacer(Modifier.height(10.dp))
                Surface(shape = RoundedCornerShape(12.dp), color = Color(0xFF3A2A10)) {
                    Text("File này chưa được slice (không có G-code) nên máy in không in được. Hãy slice trong Bambu Studio rồi xuất file \"sliced\".",
                        Modifier.padding(12.dp), style = MaterialTheme.typography.bodySmall, color = Color(0xFFFDE68A))
                }
            }
            Spacer(Modifier.height(14.dp))
            if (plates.isNotEmpty()) {
                LazyRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    items(plates) { pp ->
                        val sel = pp.index == plate
                        Column(
                            Modifier.width(104.dp).clip(RoundedCornerShape(16.dp)).background(MaterialTheme.colorScheme.surfaceContainerLow)
                                .border(2.dp, if (sel) P2SColors.Accent else Color.Transparent, RoundedCornerShape(16.dp))
                                .clickable(enabled = pp.sliced) { plate = pp.index }.alpha(if (pp.sliced) 1f else 0.4f).padding(8.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            AuthImage(if (pp.index in thumbs) thumbUrl(pp.index) else null, Modifier.size(84.dp).clip(RoundedCornerShape(10.dp)), ContentScale.Fit)
                            Text("Plate ${pp.index}", style = MaterialTheme.typography.labelMedium)
                            Text(listOfNotNull(pp.prediction.takeIf { it > 0 }?.let { fmtMin(it / 60) }, pp.weight.takeIf { it > 0 }?.let { "${it.toInt()}g" }).joinToString(" · "),
                                style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center)
                        }
                    }
                }
            } else if (sdPath == null || pm != null) {
                OutlinedTextField(plateText, { plateText = it.filter(Char::isDigit) }, label = { Text("Plate số") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            }
            Spacer(Modifier.height(14.dp))
            OptionRow(P2SIcons.Spool, "Dùng AMS", useAms, trays.isNotEmpty()) { useAms = it }
            if (useAms && fil.isNotEmpty()) fil.forEachIndexed { i, f ->
                FilamentMap(f, trays, mapping.getOrElse(i) { -1 }) { v -> mapping = mapping.toMutableList().also { m -> while (m.size <= i) m.add(-1); m[i] = v } }
            }
            OptionRow(Icons.Rounded.GridOn, "Cân bằng bàn (bed leveling)", level) { level = it }
            OptionRow(Icons.Rounded.Movie, "Timelapse", timelapse) { timelapse = it }
            OptionRow(Icons.Rounded.WaterDrop, "Hiệu chỉnh lưu lượng (flow)", flow) { flow = it }
            OptionRow(Icons.Rounded.Vibration, "Hiệu chỉnh rung (vibration)", vib) { vib = it }
            OptionRow(P2SIcons.Sweep, "Tự gạt vật khi in xong", hv && hvAllowed, hvAllowed) { hv = it }
            Text(
                when {
                    !ui.harvestReady -> "Chưa thiết lập: Cài đặt → Gạt vật khi in xong (checklist + chạy thử)."
                    badMat.isNotEmpty() -> "Không tự gạt: nhựa ${badMat.joinToString(", ")} bám chặt PEI (chỉ ${HARVEST_MATERIALS.joinToString(", ")}). Dọn bàn bằng tay."
                    file != null && check == null -> "Đang kiểm tra file…"
                    file != null && check?.ok == false -> "Không tự gạt: ${check?.reason}"
                    check?.builtIn == true || hvName -> "File đã có sẵn quy trình gạt (bản _harvest)."
                    file == null -> "Chờ bàn nguội rồi đẩy vật sang khe trái. File trong USB sẽ được tải về, kiểm tra, chèn quy trình gạt và chép lại thành bản sao _harvest."
                    else -> "Chờ bàn nguội rồi đẩy vật sang khe trái (phía camera)${if (mats.isNotEmpty()) " · nhựa ${mats.joinToString(", ")}" else ""}."
                },
                style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(start = 34.dp, bottom = 4.dp),
            )
            if (file != null && check?.ok == true && check?.builtIn != true) TextButton({ vm.makeHarvestFile(file, plateNo()); onClose() },
                Modifier.padding(start = 26.dp)) {
                Icon(Icons.Rounded.ContentCopy, null, Modifier.size(16.dp)); Spacer(Modifier.width(6.dp))
                Text("Tạo file 3mf có sẵn gạt vật (để chép vào USB / tải về)")
            }
            AiAdviceBlock(vm, ui, file?.id, if (file == null) sdPath else null, plateNo())
            Spacer(Modifier.height(18.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                if (file != null) OutlinedButton({ vm.sendFile(file, false, plateNo(), options()); onClose() }, Modifier.weight(1f).heightIn(min = 50.dp), shape = RoundedCornerShape(14.dp)) {
                    Text("Chỉ chép", textAlign = TextAlign.Center)
                }
                OutlinedButton({
                    if (file != null) vm.addToQueue(file, plateNo(), options()) else vm.addPrinterFileToQueue(sdPath!!, plateNo(), options())
                    onClose()
                }, Modifier.weight(1f).heightIn(min = 50.dp), shape = RoundedCornerShape(14.dp)) {
                    Icon(Icons.Rounded.PlaylistAdd, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Hàng đợi", textAlign = TextAlign.Center)
                }
            }
            Spacer(Modifier.height(10.dp))
            Button({
                if (file != null) vm.sendFile(file, true, plateNo(), options()) else vm.printFromSd(sdPath!!, plateNo(), options())
                onClose()
            }, Modifier.fillMaxWidth().heightIn(min = 54.dp), shape = RoundedCornerShape(14.dp), enabled = plates.isEmpty() || sliced.isNotEmpty()) {
                Icon(Icons.Rounded.PlayArrow, null); Spacer(Modifier.width(8.dp)); Text(if (file != null) "Chép & in ngay" else "In ngay")
            }
        }
    }
}

@Composable
private fun OptionRow(icon: ImageVector, label: String, value: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = P2SColors.Muted, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(12.dp))
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
        Switch(value, onChange, enabled = enabled)
    }
}

@Composable
private fun FilamentMap(f: Filament, trays: List<Tray>, selected: Int, onSelect: (Int) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val cur = trays.find { it.idx == selected }
    Row(Modifier.fillMaxWidth().padding(start = 32.dp, top = 2.dp, bottom = 2.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(18.dp).clip(RoundedCornerShape(9.dp)).background(parseHex(f.color)))
        Spacer(Modifier.width(8.dp))
        Text("${f.type} ${if (f.usedG > 0) "%.0fg".format(f.usedG) else ""}", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
        Box {
            AssistChip(onClick = { open = true }, label = { Text(cur?.let { "${it.label} ${it.type}" } ?: "Chọn khay") },
                leadingIcon = { cur?.let { Box(Modifier.size(12.dp).clip(RoundedCornerShape(6.dp)).background(parseHex(it.color))) } })
            DropdownMenu(open, { open = false }) {
                trays.forEach { t ->
                    DropdownMenuItem(text = { Text("${t.label} ${t.type}") }, onClick = { onSelect(t.idx); open = false },
                        leadingIcon = { Box(Modifier.size(14.dp).clip(RoundedCornerShape(7.dp)).background(parseHex(t.color))) })
                }
            }
        }
    }
}
