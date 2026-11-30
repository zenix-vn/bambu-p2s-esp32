package vn.zenix.p2sbridge.ui.components

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathBuilder
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.unit.dp

/**
 * Printer-specific icons drawn in the same style as Material Symbols Rounded:
 * 24px grid, 2px stroke, round caps and joins. Tinted by Icon() like any other icon.
 * The same shapes exist as SVG in server/public/icons.svg for the web app.
 */
object P2SIcons {
    private fun icon(name: String, vararg paths: PathBuilder.() -> Unit): ImageVector =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).apply {
            for (p in paths) path(
                fill = null, stroke = SolidColor(Color.Black), strokeLineWidth = 2f,
                strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round, pathBuilder = p,
            )
        }.build()

    /** 3D printer: frame, gantry with hotend, part on the bed */
    val Printer = icon("Printer",
        { moveTo(5f, 3f); horizontalLineTo(19f); arcTo(2f, 2f, 0f, false, true, 21f, 5f); verticalLineTo(19f); arcTo(2f, 2f, 0f, false, true, 19f, 21f)
          horizontalLineTo(5f); arcTo(2f, 2f, 0f, false, true, 3f, 19f); verticalLineTo(5f); arcTo(2f, 2f, 0f, false, true, 5f, 3f); close() },
        { moveTo(3f, 8f); horizontalLineTo(21f) },
        { moveTo(10f, 8f); verticalLineTo(11f); horizontalLineTo(14f); verticalLineTo(8f) },
        { moveTo(11f, 11f); lineTo(12f, 13f); lineTo(13f, 11f) },
        { moveTo(8f, 17f); horizontalLineTo(16f) },
    )

    /** hotend / nozzle */
    val Nozzle = icon("Nozzle",
        { moveTo(7f, 3f); horizontalLineTo(17f); verticalLineTo(9f); horizontalLineTo(7f); close() },
        { moveTo(9f, 9f); verticalLineTo(13f); horizontalLineTo(15f); verticalLineTo(9f) },
        { moveTo(10f, 13f); lineTo(12f, 17f); lineTo(14f, 13f) },
        { moveTo(12f, 20f); verticalLineTo(21f) },
    )

    /** heated bed: plate with heat waves */
    val Bed = icon("Bed",
        { moveTo(3f, 18f); horizontalLineTo(21f) },
        { moveTo(5f, 21f); horizontalLineTo(19f) },
        { moveTo(8f, 14f); curveTo(6.5f, 12f, 9.5f, 11f, 8f, 9f); curveTo(6.8f, 7.4f, 8.5f, 6.2f, 8f, 5f) },
        { moveTo(12f, 14f); curveTo(10.5f, 12f, 13.5f, 11f, 12f, 9f); curveTo(10.8f, 7.4f, 12.5f, 6.2f, 12f, 5f) },
        { moveTo(16f, 14f); curveTo(14.5f, 12f, 17.5f, 11f, 16f, 9f); curveTo(14.8f, 7.4f, 16.5f, 6.2f, 16f, 5f) },
    )

    /** enclosure / chamber with thermometer */
    val Chamber = icon("Chamber",
        { moveTo(5f, 3f); horizontalLineTo(19f); arcTo(2f, 2f, 0f, false, true, 21f, 5f); verticalLineTo(19f); arcTo(2f, 2f, 0f, false, true, 19f, 21f)
          horizontalLineTo(5f); arcTo(2f, 2f, 0f, false, true, 3f, 19f); verticalLineTo(5f); arcTo(2f, 2f, 0f, false, true, 5f, 3f); close() },
        { moveTo(12f, 7f); verticalLineTo(13.2f) },
        { moveTo(10.5f, 13.6f); arcTo(2.5f, 2.5f, 0f, true, false, 13.5f, 13.6f); verticalLineTo(7.5f); arcTo(1.5f, 1.5f, 0f, false, false, 10.5f, 7.5f); close() },
    )

    /** filament spool (AMS slot) */
    val Spool = icon("Spool",
        { moveTo(12f, 3f); arcTo(9f, 9f, 0f, true, true, 11.99f, 3f) },
        { moveTo(12f, 9f); arcTo(3f, 3f, 0f, true, true, 11.99f, 9f) },
        { moveTo(12f, 3f); verticalLineTo(6f) },
        { moveTo(19.8f, 16.5f); lineTo(17.2f, 15f) },
        { moveTo(4.2f, 16.5f); lineTo(6.8f, 15f) },
    )

    /** stacked layers */
    val Layers = icon("Layers",
        { moveTo(12f, 3f); lineTo(21f, 8f); lineTo(12f, 13f); lineTo(3f, 8f); close() },
        { moveTo(3f, 12.5f); lineTo(12f, 17.5f); lineTo(21f, 12.5f) },
        { moveTo(3f, 16.5f); lineTo(12f, 21.5f); lineTo(21f, 16.5f) },
    )

    /** fan */
    val Fan = icon("Fan",
        { moveTo(12f, 10f); curveTo(12f, 6f, 13f, 3f, 15.5f, 3f); curveTo(18f, 3f, 18.5f, 6f, 14f, 10.5f) },
        { moveTo(14f, 12f); curveTo(18f, 12f, 21f, 13f, 21f, 15.5f); curveTo(21f, 18f, 18f, 18.5f, 13.5f, 14f) },
        { moveTo(12f, 14f); curveTo(12f, 18f, 11f, 21f, 8.5f, 21f); curveTo(6f, 21f, 5.5f, 18f, 10f, 13.5f) },
        { moveTo(10f, 12f); curveTo(6f, 12f, 3f, 11f, 3f, 8.5f); curveTo(3f, 6f, 6f, 5.5f, 10.5f, 10f) },
        { moveTo(12f, 11f); arcTo(1f, 1f, 0f, true, true, 11.99f, 11f) },
    )

    /** speed gauge */
    val Speed = icon("Speed",
        { moveTo(4.2f, 17f); arcTo(9f, 9f, 0f, true, true, 19.8f, 17f) },
        { moveTo(12f, 14f); lineTo(16f, 9f) },
        { moveTo(12f, 13f); arcTo(1f, 1f, 0f, true, true, 11.99f, 13f) },
    )

    /** sweep a part off the plate (harvest) */
    val Sweep = icon("Sweep",
        { moveTo(3f, 20f); horizontalLineTo(21f) },
        { moveTo(14f, 3f); verticalLineTo(9f); horizontalLineTo(18f); verticalLineTo(3f) },
        { moveTo(15f, 9f); lineTo(16f, 12f); lineTo(17f, 9f) },
        { moveTo(5f, 15f); horizontalLineTo(10f); verticalLineTo(20f); horizontalLineTo(5f); close() },
        { moveTo(12f, 17f); horizontalLineTo(15f) },
        { moveTo(13f, 15f); lineTo(11.5f, 17f); lineTo(13f, 19f) },
    )

    /** upload a model */
    val Upload3mf = icon("Upload3mf",
        { moveTo(12f, 3f); lineTo(19f, 7f); verticalLineTo(15f); lineTo(12f, 19f); lineTo(5f, 15f); verticalLineTo(7f); close() },
        { moveTo(5f, 7f); lineTo(12f, 11f); lineTo(19f, 7f) },
        { moveTo(12f, 11f); verticalLineTo(19f) },
        { moveTo(9f, 22f); horizontalLineTo(15f) },
    )
}
