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
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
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
            Text("TreaderOS 宿主", fontSize = 26.sp, fontWeight = FontWeight.Bold)
            Text(
                when {
                    version != null -> "运行中 · 宿主 $version"
                    starting -> "启动中…"
                    else -> "未运行"
                },
                fontSize = 16.sp,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                if (version == null && !starting) {
                    Button(onClick = { startedAt = System.currentTimeMillis(); HostService.start(this@MainActivity) }) { Text("启动") }
                } else {
                    OutlinedButton(onClick = { startedAt = 0; HostService.stop(this@MainActivity) }) { Text("停止") }
                }
                Button(enabled = version != null, onClick = { startActivity(Intent(this@MainActivity, PanelActivity::class.java)) }) { Text("打开面板") }
            }
            HorizontalDivider()

            Text("宿主地址", fontSize = 18.sp, fontWeight = FontWeight.Bold)
            Text("在小纸 Pico 的“设置 › 宿主”里填下面的地址。手机开热点让设备连上，或者手机和设备连同一个 Wi-Fi。", fontSize = 14.sp)
            if (addresses.isEmpty()) {
                Text("没有局域网地址：打开手机热点，或者连上 Wi-Fi。", fontSize = 14.sp)
            }
            for (a in addresses) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Qr(a.url, 96)
                    Column {
                        Text(a.label, fontSize = 13.sp)
                        Text(a.url, fontSize = 18.sp, fontFamily = FontFamily.Monospace)
                        OutlinedButton(onClick = { copy(a.url) }) { Text("复制") }
                    }
                }
            }
            HorizontalDivider()

            Text("面板密码", fontSize = 18.sp, fontWeight = FontWeight.Bold)
            Text("在面板里批准设备配对、上传应用、填应用设置时要用。", fontSize = 14.sp)
            Text(password, fontSize = 20.sp, fontFamily = FontFamily.Monospace)
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedButton(onClick = { copy(password) }) { Text("复制") }
                OutlinedButton(onClick = { password = HostFiles.newPassword(this@MainActivity) }) { Text("换一个") }
            }
            if (version != null) Text("换了密码要停止再启动宿主才生效。", fontSize = 13.sp)
            HorizontalDivider()

            Text("后台运行", fontSize = 18.sp, fontWeight = FontWeight.Bold)
            Text(
                if (exempt) "已允许在后台一直运行。" else "手机可能在熄屏后停掉宿主。请允许不受电池优化限制；有的手机还要在系统设置里允许“自启动”和“后台运行”。",
                fontSize = 14.sp,
            )
            if (!exempt) Button(onClick = { askBattery() }) { Text("允许后台运行") }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("开机自动启动", fontSize = 16.sp)
                    Text("手机重启或 App 升级后，如果宿主之前在运行，就自动启动。", fontSize = 13.sp)
                }
                Switch(
                    checked = autostart,
                    onCheckedChange = { autostart = it; HostFiles.setAutostart(this@MainActivity, it) },
                    colors = SwitchDefaults.colors(checkedTrackColor = Color.Black),
                )
            }
            HorizontalDivider()

            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedButton(onClick = { startActivity(Intent(this@MainActivity, LogActivity::class.java)) }) { Text("日志") }
            }
            Text("小红书、微博、X 用手机自带的浏览器内核（WebView）抓取，要登录时登录页会在手机上打开。内置了番茄下载器，番茄书库直接能用。手机上的宿主没有 Python。", fontSize = 13.sp)
            Spacer(Modifier.height(24.dp))
        }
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
