package vn.zenix.p2sbridge.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Print
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import vn.zenix.p2sbridge.ui.AppViewModel
import vn.zenix.p2sbridge.ui.theme.P2SColors

@Composable
fun LoginScreen(vm: AppViewModel) {
    var server by remember { mutableStateOf(vm.api.baseUrl) }
    var pw by remember { mutableStateOf("") }
    var show by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    val submit = { busy = true; vm.login(server, pw) { busy = false }.invokeOnCompletion { busy = false } }

    Box(
        Modifier.fillMaxSize().background(Brush.verticalGradient(listOf(Color(0xFF0C1A33), P2SColors.Bg))).systemBarsPadding().imePadding(),
        contentAlignment = Alignment.Center,
    ) {
        Column(Modifier.widthIn(max = 420.dp).padding(28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            // app logo (same artwork as the launcher icon; the central 2/3 is the design)
            androidx.compose.foundation.Image(
                androidx.compose.ui.res.painterResource(vn.zenix.p2sbridge.R.drawable.ic_launcher_art), null,
                Modifier.size(104.dp).clip(RoundedCornerShape(30.dp))
                    .graphicsLayer(scaleX = 1.5f, scaleY = 1.5f),
                contentScale = androidx.compose.ui.layout.ContentScale.Crop,
            )
            Spacer(Modifier.height(20.dp))
            Text("P2S Bridge", style = MaterialTheme.typography.displaySmall)
            Text("Điều khiển máy in Bambu Lab P2S từ xa", style = MaterialTheme.typography.bodyMedium, color = P2SColors.Muted)
            Spacer(Modifier.height(32.dp))
            OutlinedTextField(
                server, { server = it }, label = { Text("Địa chỉ server") }, singleLine = true,
                leadingIcon = { Icon(Icons.Rounded.Dns, null) }, shape = RoundedCornerShape(16.dp),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(12.dp))
            OutlinedTextField(
                pw, { pw = it }, label = { Text("Mật khẩu") }, singleLine = true,
                leadingIcon = { Icon(Icons.Rounded.Lock, null) },
                trailingIcon = { IconButton({ show = !show }) { Icon(if (show) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility, null) } },
                visualTransformation = if (show) VisualTransformation.None else PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { if (pw.isNotEmpty() && !busy) submit() }),
                shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(24.dp))
            Button(
                onClick = { submit() }, enabled = pw.isNotEmpty() && !busy,
                shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth().height(54.dp),
            ) {
                if (busy) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
                else Text("Đăng nhập", style = MaterialTheme.typography.titleMedium)
            }
        }
    }
}
