package vn.zenix.p2sbridge.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.ImageLoader
import coil.compose.AsyncImage
import vn.zenix.p2sbridge.data.Tray
import vn.zenix.p2sbridge.ui.theme.P2SColors

val LocalImages = staticCompositionLocalOf<ImageLoader?> { null }

@Composable
fun AuthImage(url: String?, modifier: Modifier = Modifier, scale: ContentScale = ContentScale.Crop) {
    val loader = LocalImages.current ?: return
    Box(modifier.background(P2SColors.Bg)) {
        if (url != null) AsyncImage(model = url, imageLoader = loader, contentDescription = null, contentScale = scale, modifier = Modifier.fillMaxSize())
    }
}

@Composable
fun SectionCard(
    modifier: Modifier = Modifier,
    title: String? = null,
    trailing: @Composable (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Surface(modifier.fillMaxWidth(), shape = RoundedCornerShape(24.dp), color = MaterialTheme.colorScheme.surfaceContainer,
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)) {
        Column(Modifier.padding(18.dp)) {
            if (title != null || trailing != null) {
                Row(Modifier.fillMaxWidth().padding(bottom = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (title != null) Text(title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                    trailing?.invoke()
                }
            }
            content()
        }
    }
}

@Composable
fun ProgressRing(fraction: Float, color: Color, size: Dp = 148.dp, stroke: Dp = 14.dp, content: @Composable BoxScope.() -> Unit) {
    val anim by animateFloatAsState(fraction.coerceIn(0f, 1f), tween(800), label = "ring")
    Box(Modifier.size(size), contentAlignment = Alignment.Center) {
        Canvas(Modifier.fillMaxSize()) {
            val s = stroke.toPx()
            val inset = s / 2
            val arcSize = androidx.compose.ui.geometry.Size(this.size.width - s, this.size.height - s)
            val tl = androidx.compose.ui.geometry.Offset(inset, inset)
            drawArc(Color(0xFF1D2742), 0f, 360f, false, tl, arcSize, style = Stroke(s))
            drawArc(
                Brush.sweepGradient(listOf(color.copy(alpha = 0.55f), color, color)), -90f, 360f * anim, false, tl, arcSize,
                style = Stroke(s, cap = StrokeCap.Round),
            )
        }
        content()
    }
}

@Composable
fun StatTile(icon: ImageVector, label: String, value: String, modifier: Modifier = Modifier, tint: Color = P2SColors.Accent, sub: String? = null) {
    Surface(modifier, shape = RoundedCornerShape(20.dp), color = MaterialTheme.colorScheme.surfaceContainer,
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)) {
        Column(Modifier.padding(14.dp)) {
            Box(Modifier.size(32.dp).clip(RoundedCornerShape(10.dp)).background(tint.copy(alpha = 0.15f)), contentAlignment = Alignment.Center) {
                Icon(icon, null, tint = tint, modifier = Modifier.size(18.dp))
            }
            Spacer(Modifier.height(10.dp))
            Text(label, style = MaterialTheme.typography.bodySmall)
            Text(value, style = MaterialTheme.typography.titleMedium, maxLines = 1)
            if (sub != null) Text(sub, style = MaterialTheme.typography.bodySmall, maxLines = 1)
        }
    }
}

fun parseHex(c: String, fallback: Color = Color(0xFF3A4560)): Color = runCatching {
    val h = c.removePrefix("#").take(6)
    if (h.length < 6) fallback else Color(0xFF000000 or h.toLong(16))
}.getOrDefault(fallback)

@Composable
fun TrayChip(t: Tray, active: Boolean, modifier: Modifier = Modifier) {
    val borderColor = if (active) P2SColors.Accent else MaterialTheme.colorScheme.outlineVariant
    Column(
        modifier.clip(RoundedCornerShape(16.dp)).background(if (active) P2SColors.Accent.copy(alpha = 0.10f) else Color.Transparent)
            .border(if (active) 2.dp else 1.dp, borderColor, RoundedCornerShape(16.dp)).padding(vertical = 10.dp, horizontal = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier.size(30.dp).clip(CircleShape).background(if (t.present) parseHex(t.color) else Color.Transparent)
                .border(2.dp, Color.White.copy(alpha = if (t.present) 0.25f else 0.15f), CircleShape),
        )
        Spacer(Modifier.height(6.dp))
        Text(if (t.present) t.type else "—", style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(t.label + if (t.remain >= 0) " · ${t.remain}%" else "", fontSize = 10.sp, color = P2SColors.Muted)
    }
}

@Composable
fun Pill(text: String, color: Color) {
    Text(
        text, color = color, fontWeight = FontWeight.Bold, fontSize = 12.sp,
        modifier = Modifier.clip(RoundedCornerShape(50)).background(color.copy(alpha = 0.14f)).padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

/** Confirmation dialog; second = optional second confirmation step for destructive actions. */
@Composable
fun ConfirmDialog(
    title: String, text: String, confirm: String, danger: Boolean = false, second: String? = null,
    onDismiss: () -> Unit, onConfirm: () -> Unit,
) {
    var step by remember { mutableIntStateOf(0) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(if (step == 0 || second == null) text else second) },
        confirmButton = {
            Button(
                onClick = { if (second != null && step == 0) step = 1 else { onConfirm(); onDismiss() } },
                colors = if (danger) ButtonDefaults.buttonColors(containerColor = P2SColors.Red, contentColor = Color.White) else ButtonDefaults.buttonColors(),
            ) { Text(if (second != null && step == 0) "Tiếp tục" else confirm) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Huỷ") } },
        containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
    )
}

@Composable
fun EmptyHint(icon: ImageVector, text: String) {
    Column(Modifier.fillMaxWidth().padding(vertical = 24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(icon, null, tint = P2SColors.Muted, modifier = Modifier.size(36.dp))
        Spacer(Modifier.height(8.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = P2SColors.Muted)
    }
}

fun fmtMin(m: Int): String = when {
    m <= 0 -> "—"
    m >= 60 -> "${m / 60}h${(m % 60).toString().padStart(2, '0')}m"
    else -> "${m}m"
}

fun fmtMb(b: Long): String = String.format("%.1f MB", b / 1048576.0)
