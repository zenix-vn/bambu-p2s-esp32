package vn.zenix.p2sbridge.ui.screens

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import vn.zenix.p2sbridge.BuildConfigCompat
import vn.zenix.p2sbridge.service.Monitor
import vn.zenix.p2sbridge.service.Notifs
import vn.zenix.p2sbridge.data.HistoryItem
import vn.zenix.p2sbridge.data.PrinterFile
import vn.zenix.p2sbridge.data.Stat
import vn.zenix.p2sbridge.ui.AppViewModel
import vn.zenix.p2sbridge.ui.UiState
import vn.zenix.p2sbridge.ui.components.*
import vn.zenix.p2sbridge.ui.theme.P2SColors
import java.text.NumberFormat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

// ------------------------------------------------------------------ history
@Composable
fun HistoryScreen(vm: AppViewModel, ui: UiState) {
    LaunchedEffect(Unit) { vm.loadHistory() }
    val h = ui.history
    val money = NumberFormat.getInstance(Locale("vi"))
    val df = SimpleDateFormat("HH:mm dd/MM", Locale("vi"))
    var showTable by remember { mutableStateOf(false) }

    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        if (h == null) { item { Box(Modifier.fillMaxWidth().padding(40.dp), Alignment.Center) { CircularProgressIndicator() } }; return@LazyColumn }
        item {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                StatCard("Tháng này", h.month, money, Modifier.weight(1f))
                StatCard("Tổng cộng", h.all, money, Modifier.weight(1f))
            }
        }
        item {
            SectionCard(title = "Số lần in 6 tháng", trailing = { TextButton({ showTable = !showTable }) { Text(if (showTable) "Biểu đồ" else "Bảng") } }) {
                if (showTable) {
                    h.months.forEach { m ->
                        Row(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                            Text(m.label, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
                            Text("${m.stat.prints} lần · ${m.stat.ok} ok · ${m.stat.hours} giờ · ${m.stat.grams} g", style = MaterialTheme.typography.bodySmall)
                        }
                    }
                } else if (h.months.none { it.stat.prints > 0 }) EmptyHint(Icons.Rounded.BarChart, "Chưa có lần in nào hoàn tất")
                else BarChart(h.months.map { it.label to it.stat.prints })
            }
        }
        item { Text("Lịch sử in", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(start = 4.dp)) }
        h.current?.let { c -> item { HistoryRow(vm, c, "Đang in", P2SColors.Accent, "bắt đầu " + df.format(Date(c.startAt))) } }
        if (h.items.isEmpty() && h.current == null) item { EmptyHint(Icons.Rounded.History, "Lịch sử bắt đầu từ lần in tiếp theo") }
        items(h.items, key = { it.id }) { x ->
            HistoryRow(vm, x, if (x.result == "ok") "Xong" else "Lỗi ${x.pct}%", if (x.result == "ok") P2SColors.Green else P2SColors.Red,
                listOfNotNull(fmtMin(x.minutes), x.usedG.takeIf { it > 0 }?.let { "${it.toInt()} g" }, df.format(Date(x.endAt))).joinToString(" · "))
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}

@Composable
private fun StatCard(title: String, s: Stat, money: NumberFormat, modifier: Modifier) {
    SectionCard(modifier) {
        Text(title, style = MaterialTheme.typography.bodySmall)
        Text("${s.prints} lần in", style = MaterialTheme.typography.headlineSmall)
        Spacer(Modifier.height(6.dp))
        Line(Icons.Rounded.CheckCircle, "${s.ok} thành công · ${s.successRate}%")
        Line(Icons.Rounded.Schedule, "${s.hours} giờ in")
        Line(P2SIcons.Spool, "${s.grams} g nhựa")
        Line(Icons.Rounded.Payments, money.format(s.cost) + " đ")
    }
}

@Composable
private fun Line(icon: ImageVector, text: String) {
    Row(Modifier.padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = P2SColors.Muted, modifier = Modifier.size(14.dp))
        Spacer(Modifier.width(6.dp))
        Text(text, style = MaterialTheme.typography.bodySmall, maxLines = 1)
    }
}

/** Single-series bar chart; colour #0EA5E9 validated against the dark surface. */
@Composable
private fun BarChart(data: List<Pair<String, Int>>) {
    val max = (data.maxOfOrNull { it.second } ?: 1).coerceAtLeast(1)
    var sel by remember { mutableStateOf<Int?>(null) }
    Row(Modifier.fillMaxWidth().height(160.dp), verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        data.forEachIndexed { i, (label, v) ->
            Column(Modifier.weight(1f).fillMaxHeight().clickable { sel = if (sel == i) null else i }, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Bottom) {
                if (v > 0) Text("$v", style = MaterialTheme.typography.labelMedium)
                Box(Modifier.fillMaxWidth(0.55f).fillMaxHeight(0.78f * v / max + 0.01f).clip(RoundedCornerShape(topStart = 4.dp, topEnd = 4.dp))
                    .background(if (sel == null || sel == i) P2SColors.AccentDeep else P2SColors.AccentDeep.copy(alpha = 0.4f)))
                Spacer(Modifier.height(6.dp))
                Text(label, fontSize = 10.sp, color = P2SColors.Muted)
            }
        }
    }
    sel?.let { Text("${data[it].first}: ${data[it].second} lần in", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 8.dp)) }
}

@Composable
private fun HistoryRow(vm: AppViewModel, x: HistoryItem, label: String, color: androidx.compose.ui.graphics.Color, sub: String) {
    Surface(shape = RoundedCornerShape(18.dp), color = MaterialTheme.colorScheme.surfaceContainer) {
        Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(52.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceContainerHigh), contentAlignment = Alignment.Center) {
                if (x.hasThumb && x.fileId != null) AuthImage(vm.api.url("/api/files/${x.fileId}/thumb/${x.plate}"), Modifier.fillMaxSize())
                else Icon(P2SIcons.Printer, null, tint = P2SColors.Muted)
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(x.task, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(sub, style = MaterialTheme.typography.bodySmall)
            }
            Pill(label, color)
        }
    }
}

// ------------------------------------------------------------------ settings
@Composable
fun SettingsScreen(vm: AppViewModel, ui: UiState) {
    val ctx = LocalContext.current
    var askLogout by remember { mutableStateOf(false) }
    if (askLogout) ConfirmDialog("Đăng xuất?", "Bạn sẽ cần nhập lại mật khẩu.", "Đăng xuất", onDismiss = { askLogout = false }) { vm.logout() }
    val open = { path: String -> ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(vm.api.url(path)))) }

    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item {
            SectionCard(title = "Thiết bị") {
                InfoRow(Icons.Rounded.Memory, "ESP32", if (ui.device.online) "Online · firmware ${ui.device.fw}" else "Offline")
                InfoRow(Icons.Rounded.Lan, "IP trong mạng LAN", ui.device.ip.ifEmpty { "—" })
                InfoRow(P2SIcons.Printer, "Máy in", if (ui.status?.online == true) "Đã kết nối · đầu phun ${ui.status.nozzle} mm" else "Chưa kết nối")
                InfoRow(Icons.Rounded.Wifi, "WiFi", ui.status?.let { "ESP32 ${it.rssi} dBm · máy in ${it.wifi} dBm" } ?: "—")
                InfoRow(Icons.Rounded.Sync, "Kết nối trực tiếp", if (ui.live) "Đang cập nhật" else "Đang kết nối lại…")
            }
        }
        item { HarvestSettingsCard(vm, ui) }
        item { NotifySection() }
        item {
            SectionCard(title = "Trên web") {
                Text("Các cài đặt ít dùng (Telegram, cập nhật firmware, chia sẻ) nằm trên trang web.", style = MaterialTheme.typography.bodySmall)
                Spacer(Modifier.height(10.dp))
                LinkRow(Icons.Rounded.OpenInBrowser, "Mở trang quản lý") { open("/") }
            }
        }
        item {
            SectionCard(title = "Nhật ký gần đây") {
                val df = SimpleDateFormat("HH:mm:ss", Locale("vi"))
                ui.logs.takeLast(12).reversed().forEach { l ->
                    Text("${df.format(Date(l.at))}  ${l.text}", style = MaterialTheme.typography.bodySmall,
                        color = when (l.level) { "error" -> P2SColors.Red; "warn" -> P2SColors.Yellow; else -> P2SColors.Muted }, modifier = Modifier.padding(vertical = 2.dp))
                }
                if (ui.logs.isEmpty()) Text("Chưa có", style = MaterialTheme.typography.bodySmall)
            }
        }
        item {
            SectionCard {
                InfoRow(Icons.Rounded.Dns, "Server", vm.api.baseUrl)
                InfoRow(Icons.Rounded.Info, "Phiên bản app", BuildConfigCompat.versionName(ctx))
                Spacer(Modifier.height(10.dp))
                OutlinedButton({ askLogout = true }, Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                    Icon(Icons.Rounded.Logout, null); Spacer(Modifier.width(8.dp)); Text("Đăng xuất")
                }
            }
        }
    }
}

@Composable
private fun InfoRow(icon: ImageVector, label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 7.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = P2SColors.Accent, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(12.dp))
        Column {
            Text(label, style = MaterialTheme.typography.bodySmall)
            Text(value, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun LinkRow(icon: ImageVector, label: String, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).clickable(onClick = onClick).padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = P2SColors.Accent)
        Spacer(Modifier.width(12.dp))
        Text(label, Modifier.weight(1f))
        Icon(Icons.Rounded.ChevronRight, null, tint = P2SColors.Muted)
    }
}

// ------------------------------------------------------------------ phone notifications
@Composable
private fun NotifySection() {
    val ctx = LocalContext.current
    var on by remember { mutableStateOf(Monitor.enabled(ctx)) }
    // re-read when coming back from the system settings pages
    var tick by remember { mutableIntStateOf(0) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { tick++ }
    val allowed = remember(tick) { Notifs.canPost(ctx) }
    val unrestricted = remember(tick) { ctx.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(ctx.packageName) }

    SectionCard(title = "Thông báo trên điện thoại") {
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).clickable { on = !on; Monitor.setEnabled(ctx, on) }.padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Rounded.NotificationsActive, null, tint = P2SColors.Accent, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text("Theo dõi nền", style = MaterialTheme.typography.bodyMedium)
                Text("Tiến độ in cố định trên thanh thông báo, báo khi in xong, lỗi, tạm dừng, cảnh báo HMS, mất kết nối",
                    style = MaterialTheme.typography.bodySmall)
            }
            Switch(on, { on = it; Monitor.setEnabled(ctx, it) })
        }
        if (on && !allowed) WarnRow("Thông báo đang bị tắt cho app", "Bật") { openNotifySettings(ctx) }
        if (on && !unrestricted) WarnRow("Hệ thống có thể dừng app khi chạy nền để tiết kiệm pin", "Cho phép") {
            runCatching {
                ctx.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + ctx.packageName)))
            }.onFailure { ctx.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
        }
        if (on) {
            Spacer(Modifier.height(4.dp))
            LinkRow(Icons.Rounded.Tune, "Chọn loại thông báo, âm thanh") { openNotifySettings(ctx) }
            Text("Trên Honor / Huawei / Xiaomi: vào Cài đặt › Pin › Khởi chạy ứng dụng, đặt P2S Bridge thành \"Quản lý thủ công\" và bật cả 3 mục để app không bị đóng.",
                style = MaterialTheme.typography.bodySmall, color = P2SColors.Muted)
        }
    }
}

@Composable
private fun WarnRow(text: String, button: String, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Rounded.WarningAmber, null, tint = P2SColors.Yellow, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(12.dp))
        Text(text, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = P2SColors.Yellow)
        TextButton(onClick) { Text(button) }
    }
}

private fun openNotifySettings(ctx: Context) {
    ctx.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName))
}
