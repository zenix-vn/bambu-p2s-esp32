package vn.zenix.p2sbridge.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

object P2SColors {
    val Bg = Color(0xFF0B1020)
    val Surface = Color(0xFF121A2E)
    val SurfaceHigh = Color(0xFF1A2440)
    val Line = Color(0xFF1F2A44)
    val Text = Color(0xFFE8EDF5)
    val Muted = Color(0xFF8A94A6)
    val Accent = Color(0xFF38BDF8)
    val AccentDeep = Color(0xFF0EA5E9)
    val Green = Color(0xFF22C55E)
    val Yellow = Color(0xFFEAB308)
    val Orange = Color(0xFFF97316)
    val Red = Color(0xFFEF4444)
}

private val scheme = darkColorScheme(
    primary = P2SColors.Accent,
    onPrimary = Color(0xFF04121F),
    primaryContainer = Color(0xFF0C3B57),
    onPrimaryContainer = Color(0xFFCDEBFF),
    secondary = P2SColors.Green,
    onSecondary = Color(0xFF032611),
    tertiary = P2SColors.Orange,
    background = P2SColors.Bg,
    onBackground = P2SColors.Text,
    surface = P2SColors.Bg,
    onSurface = P2SColors.Text,
    surfaceVariant = P2SColors.Surface,
    onSurfaceVariant = P2SColors.Muted,
    surfaceContainer = P2SColors.Surface,
    surfaceContainerHigh = P2SColors.SurfaceHigh,
    surfaceContainerHighest = Color(0xFF223052),
    surfaceContainerLow = Color(0xFF0F1628),
    outline = Color(0xFF2B3A5E),
    outlineVariant = P2SColors.Line,
    error = P2SColors.Red,
)

private val typography = Typography(
    displaySmall = TextStyle(fontWeight = FontWeight.ExtraBold, fontSize = 36.sp, letterSpacing = (-0.5).sp),
    headlineSmall = TextStyle(fontWeight = FontWeight.Bold, fontSize = 22.sp),
    titleLarge = TextStyle(fontWeight = FontWeight.Bold, fontSize = 20.sp),
    titleMedium = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 16.sp),
    titleSmall = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 14.sp),
    bodyLarge = TextStyle(fontSize = 16.sp),
    bodyMedium = TextStyle(fontSize = 14.sp),
    bodySmall = TextStyle(fontSize = 12.sp, color = P2SColors.Muted),
    labelLarge = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 14.sp),
    labelMedium = TextStyle(fontWeight = FontWeight.Medium, fontSize = 12.sp),
)

@Composable
fun P2STheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = scheme, typography = typography, content = content)
}
