// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.net.Uri
import android.os.Build
import androidx.camera.core.ImageAnalysis
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** 设备二维码的内容：treaderos-receipts://pair?host=…&lan=…。/ The device QR: treaderos-receipts://pair?host=…&lan=…. */
fun parsePairLink(s: String): Pair<String, String>? {
    val u = runCatching { Uri.parse(s.trim()) }.getOrNull() ?: return null
    if (u.scheme != "treaderos-receipts" || u.host != "pair") return null
    val host = u.getQueryParameter("host").orEmpty()
    if (host.isEmpty()) return null
    return host to u.getQueryParameter("lan").orEmpty()
}

/** 连接宿主：扫设备上的码（或手填地址）→ 显示配对码 → 等面板批准。/ Connect to the host: scan the device's code (or
 *  type the address) → show the pairing code → wait for approval on the panel. */
@Composable
fun ConnectScreen(repo: Repo, link: Uri?, linkUsed: () -> Unit, onDone: () -> Unit, onBack: (() -> Unit)?) {
    val scope = rememberCoroutineScope()
    var host by remember { mutableStateOf(repo.prefs.host) }
    var lan by remember { mutableStateOf("") }
    var scanning by remember { mutableStateOf(false) }
    var code by remember { mutableStateOf("") }
    var state by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }

    LaunchedEffect(link) {
        link?.let { parsePairLink(it.toString()) }?.let { (h, l) ->
            host = h
            lan = l
        }
        if (link != null) linkUsed()
    }

    fun pair() {
        val h = Api.normalizeHost(host)
        if (h.isEmpty()) {
            error = "先扫设备上的码，或者填宿主地址"
            return
        }
        error = ""
        busy = true
        scope.launch {
            try {
                val start = repo.api.pairStart(h, "收据夹·" + Build.MODEL.take(24), Build.MANUFACTURER + " " + Build.MODEL)
                code = start.getString("code")
                val pairId = start.getString("pairId")
                state = "在宿主面板“设备”页找到这个配对码，点“批准”"
                val until = System.currentTimeMillis() + start.optLong("expiresIn", 600) * 1000
                while (System.currentTimeMillis() < until) {
                    delay(2000)
                    val p = runCatching { repo.api.pairPoll(h, pairId) }.getOrNull() ?: continue
                    when (p.optString("status")) {
                        "approved" -> {
                            repo.prefs.host = h
                            repo.prefs.lanHint = lan
                            repo.prefs.token = p.getString("token")
                            repo.prefs.deviceId = p.optString("deviceId")
                            repo.prefs.since = 0
                            state = "批准了，正在取收据…"
                            repo.api.fetchLan()
                            repo.sync()
                            onDone()
                            return@launch
                        }
                        "rejected" -> {
                            error = "面板上点了拒绝"
                            break
                        }
                        "expired" -> {
                            error = "配对码过期了，再试一次"
                            break
                        }
                    }
                }
                if (error.isEmpty()) error = "等太久了，配对码过期了，再试一次"
            } catch (e: ApiError) {
                error = e.message ?: "连不上宿主"
            } finally {
                busy = false
                code = ""
                state = ""
            }
        }
    }

    Column(Modifier.fillMaxSize()) {
        TopBar("连接宿主", onBack)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp)) {
            if (code.isNotEmpty()) {
                Text("配对码", color = Muted, fontSize = 14.sp, modifier = Modifier.fillMaxWidth(), textAlign = TextAlign.Center)
                Text(code.chunked(3).joinToString(" "), fontSize = 44.sp, fontWeight = FontWeight.Bold, fontFamily = FontFamily.Monospace,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp), textAlign = TextAlign.Center)
                Text(state, fontSize = 15.sp, modifier = Modifier.fillMaxWidth(), textAlign = TextAlign.Center)
                Spacer(Modifier.height(12.dp))
                Text("面板只在家里的局域网能打开，所以第一次要在家里配对；以后在外面也能传。", color = Muted, fontSize = 13.sp)
                Spacer(Modifier.height(16.dp))
                CircularProgressIndicator(color = Ink, modifier = Modifier.align(Alignment.CenterHorizontally))
                return@Column
            }
            Text("收据夹客户端把拍的收据传到你自己的 TreaderOS 宿主上，只访问收据夹这一个应用。", fontSize = 15.sp)
            Spacer(Modifier.height(16.dp))
            Text("① 在墨水屏设备上打开“收据夹 › 连接手机”，扫上面那个码。", fontSize = 15.sp)
            Spacer(Modifier.height(8.dp))
            if (scanning) {
                QrScanner(Modifier.fillMaxWidth().aspectRatio(1f)) { text ->
                    val p = parsePairLink(text)
                    if (p != null) {
                        host = p.first
                        lan = p.second
                        scanning = false
                    }
                }
                TextButtonPlain("不扫了", { scanning = false })
            } else SecondaryButton("扫设备上的码", Modifier.fillMaxWidth()) { scanning = true }
            Spacer(Modifier.height(12.dp))
            OutlinedTextField(host, { host = it }, Modifier.fillMaxWidth(), label = { Text("宿主地址（扫码自动填）") }, singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
            if (lan.isNotEmpty() && lan != host) Text("家里的局域网地址：$lan（配对后自动走局域网）", color = Muted, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp))
            Spacer(Modifier.height(16.dp))
            Text("② 点“连接”，手机上会出现配对码，到宿主面板“设备”页批准。", fontSize = 15.sp)
            Spacer(Modifier.height(12.dp))
            PrimaryButton(if (busy) "正在连接…" else "连接", Modifier.fillMaxWidth(), enabled = !busy) { pair() }
            if (error.isNotEmpty()) Text(error, color = androidx.compose.ui.graphics.Color(0xFFB3261E), modifier = Modifier.padding(top = 12.dp))
        }
    }
}

/** 相机扫二维码（zxing 读亮度平面）。/ Scan a QR code with the camera (zxing on the luma plane). */
@Composable
fun QrScanner(modifier: Modifier, onText: (String) -> Unit) {
    WithCamera {
        val reader = remember {
            MultiFormatReader().apply { setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE), DecodeHintType.TRY_HARDER to true)) }
        }
        val analyzer = remember {
            ImageAnalysis.Analyzer { image ->
                try {
                    val plane = image.planes[0]
                    val buf = plane.buffer
                    val data = ByteArray(buf.remaining()).also { buf.get(it) }
                    val src = PlanarYUVLuminanceSource(data, plane.rowStride, image.height, 0, 0, image.width, image.height, false)
                    val r = runCatching { reader.decodeWithState(BinaryBitmap(HybridBinarizer(src))) }.getOrNull()
                    reader.reset()
                    if (r != null) android.os.Handler(android.os.Looper.getMainLooper()).post { onText(r.text) }
                } finally {
                    image.close()
                }
            }
        }
        CameraView(modifier, analyzer)
    }
}
