// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.graphics.Bitmap
import android.graphics.Matrix
import android.graphics.PointF
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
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
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

val PAYS = listOf("微信支付", "支付宝", "银行卡", "现金", "医保卡")

/** 确认一张：看拉正后的图（能切回原图、拖四角重做、转 90°），填金额日期等，放进上传队列。/ Confirm a shot: the
 *  flattened picture (switch to the original, drag the corners, rotate 90°), fill in amount, date and so on, then queue
 *  it for upload. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ConfirmScreen(repo: Repo, shot: Captured, onDone: (again: Boolean) -> Unit, onRetake: () -> Unit) {
    val scope = rememberCoroutineScope()
    var quad by remember { mutableStateOf(shot.quad) }
    var corners by remember { mutableStateOf(false) }
    var showOrig by remember { mutableStateOf(false) }
    var turns by remember { mutableIntStateOf(0) }
    var processed by remember { mutableStateOf<Bitmap?>(null) }
    var saving by remember { mutableStateOf(false) }
    var amount by remember { mutableStateOf("") }
    var date by remember { mutableStateOf(SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.CHINA).format(Date())) }
    var shop by remember { mutableStateOf("") }
    var tag by remember { mutableStateOf("") }
    var pay by remember { mutableStateOf("") }
    var note by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }

    LaunchedEffect(quad, turns) {
        processed = null
        processed = withContext(Dispatchers.Default) {
            val b = DocScanner.process(shot.photo, quad, repo.prefs.longEdge)
            if (turns % 4 == 0) b else Bitmap.createBitmap(b, 0, 0, b.width, b.height, Matrix().apply { postRotate(90f * turns) }, true)
        }
    }

    fun save(again: Boolean) {
        val p = processed ?: return
        val amt = amount.trim().replace("¥", "").replace(",", "")
        if (amt.isNotEmpty() && amt.toDoubleOrNull() == null) {
            error = "金额只能写数字"
            return
        }
        if (!Regex("^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2})?$").matches(date.trim())) {
            error = "日期写成 2026-12-02 18:03"
            return
        }
        saving = true
        scope.launch {
            val meta = JSONObject().put("at", date.trim()).put("shop", shop.trim()).put("tag", tag).put("pay", pay.trim()).put("note", note.trim())
            if (amt.isNotEmpty()) meta.put("amount", amt.toDouble())
            withContext(Dispatchers.IO) {
                val orig = if (turns % 4 == 0) shot.photo else Bitmap.createBitmap(shot.photo, 0, 0, shot.photo.width, shot.photo.height, Matrix().apply { postRotate(90f * turns) }, true)
                repo.store.addShot(p, orig, meta)
            }
            repo.kick()
            onDone(again)
        }
    }

    Column(Modifier.fillMaxSize()) {
        TopBar("确认收据", onRetake) { TextButtonPlain("重拍", onRetake) }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
            Box(Modifier.fillMaxWidth().aspectRatio(3f / 4f).background(Soft), contentAlignment = Alignment.Center) {
                when {
                    corners -> CornerEditor(shot.photo, quad) { quad = it }
                    showOrig -> Image(shot.photo.asImageBitmap(), "原图", Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
                    processed != null -> Image(processed!!.asImageBitmap(), "拉正后", Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
                    else -> CircularProgressIndicator(color = Ink)
                }
            }
            Row(Modifier.fillMaxWidth().padding(8.dp), horizontalArrangement = Arrangement.SpaceEvenly) {
                TextButtonPlain(if (showOrig) "看拉正后的" else "看原图", { showOrig = !showOrig; corners = false })
                TextButtonPlain(if (corners) "调好了" else "调整四角", { corners = !corners; showOrig = false })
                TextButtonPlain("转 90°", { turns++ })
            }
            Column(Modifier.padding(horizontal = 16.dp)) {
                OutlinedTextField(amount, { amount = it }, Modifier.fillMaxWidth(), label = { Text("金额（可不填）") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
                OutlinedTextField(date, { date = it }, Modifier.fillMaxWidth(), label = { Text("日期") }, singleLine = true)
                OutlinedTextField(shop, { shop = it }, Modifier.fillMaxWidth(), label = { Text("商家") }, singleLine = true)
                Text("标签", color = Muted, fontSize = 13.sp, modifier = Modifier.padding(top = 10.dp, bottom = 6.dp))
                FlowRow { for (t in repo.prefs.tags) Chip(t, tag == t) { tag = if (tag == t) "" else t } }
                Text("付款方式", color = Muted, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp, bottom = 6.dp))
                FlowRow { for (t in PAYS) Chip(t, pay == t) { pay = if (pay == t) "" else t } }
                OutlinedTextField(note, { note = it }, Modifier.fillMaxWidth(), label = { Text("备注") })
                if (error.isNotEmpty()) Text(error, color = Color(0xFFB3261E), modifier = Modifier.padding(top = 8.dp))
                Spacer(Modifier.height(12.dp))
            }
        }
        Row(Modifier.fillMaxWidth().padding(12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            SecondaryButton("上传，回列表", Modifier.weight(1f), enabled = processed != null && !saving) { save(false) }
            PrimaryButton("上传，接着拍", Modifier.weight(1f), enabled = processed != null && !saving) { save(true) }
        }
    }
}

/** 在原图上拖四个角。/ Drag the four corners on the original. */
@Composable
fun CornerEditor(photo: Bitmap, quad: List<PointF>, onChange: (List<PointF>) -> Unit) {
    var box by remember { mutableStateOf(IntSize.Zero) }
    val img = remember(photo) { photo.asImageBitmap() }
    // 图在框里按比例缩放、居中。/ The picture fits the box, centred.
    fun fit(): Triple<Float, Float, Float> {
        if (box.width == 0) return Triple(1f, 0f, 0f)
        val k = minOf(box.width.toFloat() / photo.width, box.height.toFloat() / photo.height)
        return Triple(k, (box.width - photo.width * k) / 2, (box.height - photo.height * k) / 2)
    }
    var dragging by remember { mutableIntStateOf(-1) }
    var pts by remember(quad) { mutableStateOf(quad) }
    Box(Modifier.fillMaxSize().onSizeChanged { box = it }) {
        Image(img, "原图", Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
        Canvas(Modifier.fillMaxSize().pointerInput(box) {
            detectDragGestures(
                onDragStart = { o ->
                    val (k, dx, dy) = fit()
                    dragging = pts.indices.minByOrNull { i -> (pts[i].x * k + dx - o.x).let { it * it } + (pts[i].y * k + dy - o.y).let { it * it } } ?: -1
                },
                onDragEnd = {
                    dragging = -1
                    onChange(pts)
                },
                onDrag = { change, d ->
                    change.consume()
                    if (dragging >= 0) {
                        val (k, _, _) = fit()
                        pts = pts.toMutableList().also {
                            val p = it[dragging]
                            it[dragging] = PointF((p.x + d.x / k).coerceIn(0f, photo.width - 1f), (p.y + d.y / k).coerceIn(0f, photo.height - 1f))
                        }
                    }
                },
            )
        }) {
            val (k, dx, dy) = fit()
            val p = Path().apply {
                moveTo(pts[0].x * k + dx, pts[0].y * k + dy)
                for (i in 1..3) lineTo(pts[i].x * k + dx, pts[i].y * k + dy)
                close()
            }
            drawPath(p, Color(0xFF00C853), style = Stroke(3.dp.toPx()))
            for (c in pts) {
                drawCircle(Color.White, 14.dp.toPx(), Offset(c.x * k + dx, c.y * k + dy))
                drawCircle(Color(0xFF00C853), 14.dp.toPx(), Offset(c.x * k + dx, c.y * k + dy), style = Stroke(3.dp.toPx()))
            }
        }
        Text("拖白点对准收据的四个角", color = Color.White, fontSize = 13.sp,
            modifier = Modifier.align(Alignment.BottomCenter).background(Color(0x99000000)).padding(horizontal = 10.dp, vertical = 4.dp))
    }
}
