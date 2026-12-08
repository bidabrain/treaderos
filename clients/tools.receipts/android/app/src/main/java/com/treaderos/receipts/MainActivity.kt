// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.PointF
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

val Ink = Color(0xFF1B1C19)
val Paper = Color.White
val Muted = Color(0xFF6B6C66)
val Line = Color(0xFFD9D8D2)
val Soft = Color(0xFFF1F0EC)

/** 拍好、还没上传的一张：原图（缩到长边 3000 以内）和找到的四个角。/ A shot not yet confirmed: the picture (long edge
 *  within 3000) and the corners found. */
class Captured(val photo: Bitmap, val quad: List<PointF>)

sealed interface Screen {
    data object Connect : Screen
    data object Home : Screen
    data object Camera : Screen
    data class Confirm(val shot: Captured) : Screen
    data class Detail(val id: String) : Screen
    data object Settings : Screen
}

class MainActivity : ComponentActivity() {
    private val deepLink = mutableStateOf<Uri?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        deepLink.value = intent?.data
        val repo = (application as ReceiptsApp).repo
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = Ink, onPrimary = Paper, background = Paper, surface = Paper, onSurface = Ink, secondary = Ink)) {
                Surface(Modifier.fillMaxSize(), color = Paper) {
                    App(repo, deepLink.value) { deepLink.value = null }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.data?.let { deepLink.value = it }
    }
}

@Composable
fun App(repo: Repo, link: Uri?, linkUsed: () -> Unit) {
    var stack by remember { mutableStateOf(listOf<Screen>(if (repo.prefs.paired) Screen.Home else Screen.Connect)) }
    val go: (Screen) -> Unit = { stack = stack + it }
    val back: () -> Unit = { if (stack.size > 1) stack = stack.dropLast(1) }
    val reset: (Screen) -> Unit = { stack = listOf(it) }
    LaunchedEffect(Unit) { withContext(Dispatchers.Default) { DocScanner.init() } }
    // 扫了设备上的二维码打开的：去连接页，地址填好。/ Opened from the device's QR code: to the connect page, filled in.
    LaunchedEffect(link) { if (link != null && stack.last() != Screen.Connect) stack = stack + Screen.Connect }
    BackHandler(enabled = stack.size > 1) { back() }
    Box(Modifier.fillMaxSize().safeDrawingPadding()) {
        when (val s = stack.last()) {
            Screen.Connect -> ConnectScreen(repo, link, linkUsed, onDone = { reset(Screen.Home) }, onBack = if (stack.size > 1) back else null)
            Screen.Home -> HomeScreen(repo, go)
            Screen.Camera -> CameraScreen(repo, onShot = { stack = stack.dropLast(1) + Screen.Confirm(it) }, onBack = back)
            is Screen.Confirm -> ConfirmScreen(repo, s.shot, onDone = { again -> stack = stack.dropLast(1) + if (again) listOf(Screen.Camera) else emptyList() }, onRetake = { stack = stack.dropLast(1) + Screen.Camera })
            is Screen.Detail -> DetailScreen(repo, s.id, onBack = back)
            Screen.Settings -> SettingsScreen(repo, onBack = back, onLeft = { reset(Screen.Connect) })
        }
    }
}

// ---- 小积木 / Small pieces ----

@Composable
fun TopBar(title: String, onBack: (() -> Unit)?, actions: @Composable () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        if (onBack != null) TextButtonPlain("‹ 返回", onBack)
        Text(title, fontSize = 20.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(horizontal = 8.dp).weight(1f))
        actions()
    }
}

@Composable
fun TextButtonPlain(text: String, onClick: () -> Unit, enabled: Boolean = true) {
    androidx.compose.material3.TextButton(onClick = onClick, enabled = enabled) { Text(text, color = if (enabled) Ink else Muted, fontSize = 15.sp) }
}

@Composable
fun PrimaryButton(text: String, modifier: Modifier = Modifier, enabled: Boolean = true, onClick: () -> Unit) {
    Button(onClick, modifier, enabled = enabled, shape = RoundedCornerShape(24.dp), colors = ButtonDefaults.buttonColors(containerColor = Ink, contentColor = Paper)) {
        Text(text, fontSize = 16.sp)
    }
}

@Composable
fun SecondaryButton(text: String, modifier: Modifier = Modifier, enabled: Boolean = true, onClick: () -> Unit) {
    OutlinedButton(onClick, modifier, enabled = enabled, shape = RoundedCornerShape(24.dp), border = BorderStroke(1.dp, Ink)) {
        Text(text, color = Ink, fontSize = 16.sp)
    }
}

@Composable
fun Chip(text: String, selected: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(16.dp)
    Box(
        Modifier.padding(end = 8.dp, bottom = 8.dp)
            .background(if (selected) Ink else Paper, shape)
            .then(if (selected) Modifier else Modifier.background(Paper, shape))
            .androidxBorder(selected, shape)
            .clickableNoRipple(onClick)
            .padding(horizontal = 14.dp, vertical = 6.dp),
    ) { Text(text, color = if (selected) Paper else Ink, fontSize = 14.sp) }
}

@Composable
fun Section(text: String) {
    Text(text, color = Muted, fontSize = 13.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(start = 16.dp, top = 14.dp, bottom = 4.dp))
}

@Composable
fun Notice(text: String) {
    if (text.isEmpty()) return
    Text(text, color = Paper, fontSize = 13.sp, modifier = Modifier.fillMaxWidth().background(Ink).padding(horizontal = 16.dp, vertical = 8.dp))
}

@Composable
fun Centered(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) { content() }
}

/** 从文件读一张图（按需缩小），version 变了重读。/ Read a picture from a file (downsampled); rereads on a new version. */
@Composable
fun rememberPicture(file: File?, maxSide: Int, version: Int = 0): ImageBitmap? {
    val state = produceState<ImageBitmap?>(null, file?.path, version) {
        value = withContext(Dispatchers.IO) { file?.let { decodeSampled(it, maxSide)?.asImageBitmap() } }
    }
    return state.value
}

fun decodeSampled(f: File, maxSide: Int): Bitmap? {
    if (!f.exists()) return null
    val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(f.path, o)
    var s = 1
    while (maxOf(o.outWidth, o.outHeight) / (s * 2) >= maxSide) s *= 2
    return BitmapFactory.decodeFile(f.path, BitmapFactory.Options().apply { inSampleSize = s })
}

fun money(v: Double?): String = if (v == null) "—" else "¥" + String.format("%.2f", v)

fun monthName(ym: String): String = if (ym.length < 7) ym else ym.take(4) + " 年 " + ym.substring(5, 7).toInt() + " 月"

fun stamp(ms: Long): String = if (ms <= 0) "还没有" else java.text.SimpleDateFormat("MM-dd HH:mm", java.util.Locale.CHINA).format(java.util.Date(ms))
