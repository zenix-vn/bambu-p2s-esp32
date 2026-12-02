package vn.zenix.p2sbridge

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import vn.zenix.p2sbridge.service.Monitor
import vn.zenix.p2sbridge.service.Notifs
import vn.zenix.p2sbridge.ui.AppViewModel
import vn.zenix.p2sbridge.ui.components.LocalImages
import vn.zenix.p2sbridge.ui.components.P2SIcons
import vn.zenix.p2sbridge.ui.screens.*
import vn.zenix.p2sbridge.ui.theme.P2SColors
import vn.zenix.p2sbridge.ui.theme.P2STheme

object BuildConfigCompat {
    fun versionName(ctx: Context): String =
        runCatching { ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "" }.getOrDefault("")
}

private enum class Tab(val label: String, val icon: ImageVector) {
    Status("Trạng thái", P2SIcons.Printer),
    Print("In file", P2SIcons.Upload3mf),
    Queue("Hàng đợi", Icons.Rounded.QueuePlayNext),
    History("Lịch sử", Icons.Rounded.History),
    Settings("Cài đặt", Icons.Rounded.Settings),
}

class MainActivity : ComponentActivity() {
    private val vm: AppViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        handleIntent(intent)
        setContent {
            P2STheme {
                CompositionLocalProvider(LocalImages provides vm.images) { App(vm) }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    // a .3mf shared to / opened with the app is uploaded right away
    private fun handleIntent(i: Intent?) {
        val uri: Uri? = when (i?.action) {
            Intent.ACTION_SEND -> if (android.os.Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                                  else @Suppress("DEPRECATION") i.getParcelableExtra(Intent.EXTRA_STREAM)
            Intent.ACTION_VIEW -> i.data
            else -> null
        }
        if (uri != null && vm.api.loggedIn) vm.upload(uri)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun App(vm: AppViewModel) {
    val ui by vm.ui.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(Unit) { vm.messages.collect { snackbar.currentSnackbarData?.dismiss(); snackbar.showSnackbar(it) } }
    LifecycleEventEffect(Lifecycle.Event.ON_START) { vm.startLive() }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { vm.stopLive() }
    // background monitor (ongoing progress + push notifications) runs while logged in
    val ctx = LocalContext.current
    val askPost = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { Monitor.start(ctx) }
    LaunchedEffect(ui.loggedIn) {
        if (ui.loggedIn) {
            if (Monitor.enabled(ctx) && !Notifs.hasPostPermission(ctx) && android.os.Build.VERSION.SDK_INT >= 33)
                askPost.launch(android.Manifest.permission.POST_NOTIFICATIONS)
            Monitor.start(ctx)
        } else Monitor.stop(ctx)
    }

    if (!ui.loggedIn) {
        Box { LoginScreen(vm); SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter).navigationBarsPadding()) }
        return
    }
    var tab by rememberSaveable { mutableStateOf(Tab.Status) }
    val openFile by vm.openFile.collectAsStateWithLifecycle()
    var sdPath by remember { mutableStateOf<String?>(null) }
    if (openFile != null || sdPath != null) {
        PrintSheet(vm, ui, openFile, sdPath) { vm.openFile.value = null; sdPath = null }
    }
    LaunchedEffect(openFile) { if (openFile != null) tab = Tab.Print }
    val look = stateLook(ui)

    Scaffold(
        topBar = {
            CenterAlignedTopAppBar(
                title = { Text(tab.label, style = MaterialTheme.typography.titleLarge) },
                navigationIcon = {
                    Row(Modifier.padding(start = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(P2SIcons.Printer, null, tint = P2SColors.Accent)
                    }
                },
                actions = {
                    Row(Modifier.padding(end = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(8.dp).clip(CircleShape).background(look.color))
                        Spacer(Modifier.width(6.dp))
                        Text(look.label, style = MaterialTheme.typography.labelMedium, color = look.color)
                    }
                },
                colors = TopAppBarDefaults.centerAlignedTopAppBarColors(containerColor = P2SColors.Bg),
            )
        },
        bottomBar = {
            NavigationBar(containerColor = MaterialTheme.colorScheme.surfaceContainerLow) {
                Tab.entries.forEach { t ->
                    NavigationBarItem(
                        selected = tab == t, onClick = { tab = t },
                        icon = { Icon(t.icon, t.label) }, label = { Text(t.label, maxLines = 1) },
                        colors = NavigationBarItemDefaults.colors(indicatorColor = P2SColors.Accent.copy(alpha = 0.18f), selectedIconColor = P2SColors.Accent, selectedTextColor = P2SColors.Accent),
                    )
                }
            }
        },
        snackbarHost = { SnackbarHost(snackbar) },
        containerColor = P2SColors.Bg,
    ) { pad ->
        AnimatedContent(tab, Modifier.padding(pad), transitionSpec = { fadeIn() togetherWith fadeOut() }, label = "tab") { t ->
            when (t) {
                Tab.Status -> StatusScreen(vm, ui)
                Tab.Print -> PrintScreen(vm, ui) { sdPath = it }
                Tab.Queue -> QueueScreen(vm, ui)
                Tab.History -> HistoryScreen(vm, ui)
                Tab.Settings -> SettingsScreen(vm, ui)
            }
        }
    }
}
