// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

// 主界面：宿主状态、启动 / 停止、手机的局域网地址（设备“设置 › 宿主”里填）和二维码、面板密码、打开面板、看日志、
// 电池优化。黑白配色，和墨水屏一样。
// The main screen: host status, start / stop, the phone's LAN addresses (entered in the device's Settings › Host) with
// a QR code, the panel password, opening the panel, logs and battery optimization. Black and white like the e-ink
// screen.
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = Color.Black, onPrimary = Color.White, background = Color.White, surface = Color.White)) {
                Screen()
            }
        }
    }

    private fun health(): String? = try {
        val c = URL("http://127.0.0.1:${HostFiles.PORT}/healthz").openConnection() as HttpURLConnection
        c.connectTimeout = 1500
        c.readTimeout = 1500
        c.inputStream.bufferedReader().use { JSONObject(it.readText()).optString("version", "?") }
    } catch (e: Exception) {
        null
    }

    private fun batteryExempt() = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)

    @SuppressLint("BatteryLife")
    private fun askBattery() {
        startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
    }

    private fun copy(text: String) {
        getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("TreaderOS", text))
    }

    @Composable
    private fun Screen() {
        var version by remember { mutableStateOf<String?>(null) }
        var startedAt by remember { mutableLongStateOf(0L) }
        var addresses by remember { mutableStateOf(HostFiles.addresses()) }
        var password by remember { mutableStateOf(HostFiles.password(this)) }
        var exempt by remember { mutableStateOf(batteryExempt()) }
        var autostart by remember { mutableStateOf(HostFiles.autostart(this)) }
        LaunchedEffect(Unit) {
            while (true) {
                version = withContext(Dispatchers.IO) { health() }
                addresses = withContext(Dispatchers.IO) { HostFiles.addresses() }
                exempt = batteryExempt()
                delay(2000)
            }
        }
        val starting = version == null && System.currentTimeMillis() - startedAt < 60_000
        Column(
            Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(stringResource(R.string.app_name), fontSize = 26.sp, fontWeight = FontWeight.Bold)
            Text(
                when {
                    version != null -> stringResource(R.string.status_running, version!!)
                    starting -> stringResource(R.string.status_starting)
                    else -> stringResource(R.string.status_stopped)
                },
                fontSize = 16.sp,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                if (version == null && !starting) {
                    Button(onClick = { startedAt = System.currentTimeMillis(); HostService.start(this@MainActivity) }) { Text(stringResource(R.string.start)) }
                } else {
                    OutlinedButton(onClick = { startedAt = 0; HostService.stop(this@MainActivity) }) { Text(stringResource(R.string.stop)) }
                }
                Button(enabled = version != null, onClick = { startActivity(Intent(this@MainActivity, PanelActivity::class.java)) }) { Text(stringResource(R.string.open_panel)) }
            }
            HorizontalDivider()

            Text(stringResource(R.string.addr_title), fontSize = 18.sp, fontWeight = FontWeight.Bold)
            Text(stringResource(R.string.addr_hint), fontSize = 14.sp)
            if (addresses.isEmpty()) {
                Text(stringResource(R.string.addr_none), fontSize = 14.sp)
            }
            for (a in addresses) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Qr(a.url, 96)
                    Column {
                        Text(addrLabel(a.label), fontSize = 13.sp)
                        Text(a.url, fontSize = 18.sp, fontFamily = FontFamily.Monospace)
                        OutlinedButton(onClick = { copy(a.url) }) { Text(stringResource(R.string.copy)) }
                    }
                }
            }
            HorizontalDivider()

            Text(stringResource(R.string.pw_title), fontSize = 18.sp, fontWeight = FontWeight.Bold)
            Text(stringResource(R.string.pw_hint), fontSize = 14.sp)
            Text(password, fontSize = 20.sp, fontFamily = FontFamily.Monospace)
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedButton(onClick = { copy(password) }) { Text(stringResource(R.string.copy)) }
                OutlinedButton(onClick = { password = HostFiles.newPassword(this@MainActivity) }) { Text(stringResource(R.string.pw_new)) }
            }
            if (version != null) Text(stringResource(R.string.pw_restart), fontSize = 13.sp)
            HorizontalDivider()

            Text(stringResource(R.string.bg_title), fontSize = 18.sp, fontWeight = FontWeight.Bold)
            Text(
                stringResource(if (exempt) R.string.bg_ok else R.string.bg_warn),
                fontSize = 14.sp,
            )
            if (!exempt) Button(onClick = { askBattery() }) { Text(stringResource(R.string.bg_allow)) }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(stringResource(R.string.autostart), fontSize = 16.sp)
                    Text(stringResource(R.string.autostart_hint), fontSize = 13.sp)
                }
                Switch(
                    checked = autostart,
                    onCheckedChange = { autostart = it; HostFiles.setAutostart(this@MainActivity, it) },
                    colors = SwitchDefaults.colors(checkedTrackColor = Color.Black),
                )
            }
            HorizontalDivider()

            TomatoFiles(running = version != null || starting)
            HorizontalDivider()

            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedButton(onClick = { startActivity(Intent(this@MainActivity, LogActivity::class.java)) }) { Text(stringResource(R.string.title_log)) }
            }
            Text(stringResource(R.string.footer), fontSize = 13.sp)
            Spacer(Modifier.height(24.dp))
        }
    }

    // 番茄下载器的文件：书和听书语音各占多少；“清理语音”随时可点（正在生成的那一章会失败，再点一次就好），
    // “全部清空”要先停止宿主，免得删到下载器正在写的书。两个都先确认。/ The Tomato downloader's files: how much
    // books and listening audio take; "clear audio" works any time (a chapter being made fails and is simply tapped
    // again), "clear everything" needs the host stopped so nothing the downloader is writing goes. Both ask first.
    @Composable
    private fun TomatoFiles(running: Boolean) {
        val scope = rememberCoroutineScope()
        var usage by remember { mutableStateOf<Pair<Long, Long>?>(null) }
        var ask by remember { mutableStateOf(0) } // 0 不问，1 清理语音，2 全部清空 / 0 none, 1 audio, 2 everything
        var busy by remember { mutableStateOf(false) }
        LaunchedEffect(busy) { if (!busy) usage = withContext(Dispatchers.IO) { HostFiles.tomatoUsage(this@MainActivity) } }
        fun size(n: Long) = android.text.format.Formatter.formatShortFileSize(this, n)

        Text(stringResource(R.string.tomato_title), fontSize = 18.sp, fontWeight = FontWeight.Bold)
        Text(stringResource(R.string.tomato_hint), fontSize = 14.sp)
        Text(
            usage?.let { stringResource(R.string.tomato_usage, size(it.first), size(it.second)) } ?: "…",
            fontSize = 16.sp,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            OutlinedButton(enabled = !busy && (usage?.second ?: 0L) > 0, onClick = { ask = 1 }) { Text(stringResource(R.string.tomato_clear_audio)) }
            OutlinedButton(enabled = !busy && !running, onClick = { ask = 2 }) { Text(stringResource(R.string.tomato_clear_all)) }
        }
        if (running) Text(stringResource(R.string.tomato_stop_first), fontSize = 13.sp)
        if (ask != 0) {
            val all = ask == 2
            AlertDialog(
                onDismissRequest = { ask = 0 },
                title = { Text(stringResource(if (all) R.string.tomato_clear_all else R.string.tomato_clear_audio)) },
                text = { Text(stringResource(if (all) R.string.tomato_confirm_all else R.string.tomato_confirm_audio)) },
                confirmButton = {
                    TextButton(onClick = {
                        ask = 0
                        busy = true
                        scope.launch {
                            withContext(Dispatchers.IO) {
                                if (all) HostFiles.clearTomatoBooks(this@MainActivity) else HostFiles.clearTomatoAudio(this@MainActivity)
                            }
                            busy = false
                        }
                    }) { Text(stringResource(R.string.tomato_delete)) }
                },
                dismissButton = { TextButton(onClick = { ask = 0 }) { Text(stringResource(R.string.tomato_cancel)) } },
            )
        }
    }

    // 地址那一行的说明：热点、Wi-Fi、有线按手机语言显示，别的网卡照写名字。/ The address line's label: hotspot,
    // Wi-Fi and wired follow the phone's language; other interfaces show their name.
    @Composable
    private fun addrLabel(label: String): String = when (label) {
        HostFiles.HOTSPOT -> stringResource(R.string.addr_hotspot)
        HostFiles.WIRED -> stringResource(R.string.addr_wired)
        else -> label
    }

    @Composable
    private fun Qr(text: String, sizeDp: Int) {
        val bmp = remember(text) { qrBitmap(text) }
        Image(bmp.asImageBitmap(), contentDescription = text, modifier = Modifier.size(sizeDp.dp))
    }

    private fun qrBitmap(text: String): Bitmap {
        val m = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0)
        val scale = 8
        val bmp = Bitmap.createBitmap(m.width * scale, m.height * scale, Bitmap.Config.RGB_565)
        for (y in 0 until m.height) for (x in 0 until m.width) {
            val color = if (m.get(x, y)) android.graphics.Color.BLACK else android.graphics.Color.WHITE
            for (dy in 0 until scale) for (dx in 0 until scale) bmp.setPixel(x * scale + dx, y * scale + dy, color)
        }
        return bmp
    }
}
