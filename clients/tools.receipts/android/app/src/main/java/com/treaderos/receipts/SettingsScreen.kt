// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.content.Intent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale

/** 设置：导出分享、宿主和网络、上传画质、缓存、断开。/ Settings: export and share, host and network, upload quality,
 *  cache, leaving the host. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsScreen(repo: Repo, onBack: () -> Unit, onLeft: () -> Unit) {
    val p = repo.prefs
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val receipts by repo.store.receipts.collectAsState()
    val pics by repo.store.picturesVersion.collectAsState()
    var range by remember { mutableIntStateOf(0) }
    var orig by remember { mutableStateOf(false) }
    var exporting by remember { mutableStateOf(false) }
    var msg by remember { mutableStateOf("") }
    var useLan by remember { mutableStateOf(p.useLan) }
    var wifiOrig by remember { mutableStateOf(p.origWifiOnly) }
    var edge by remember { mutableIntStateOf(p.longEdge) }
    var cache by remember { mutableIntStateOf(p.cacheMB) }
    var leave by remember { mutableStateOf(false) }
    val usage = remember(pics, receipts) { repo.store.usage() }

    val ym = SimpleDateFormat("yyyy-MM", Locale.CHINA)
    val now = Calendar.getInstance()
    val thisMonth = ym.format(now.time)
    val lastMonth = ym.format((now.clone() as Calendar).apply { add(Calendar.MONTH, -1) }.time)
    val year = now.get(Calendar.YEAR).toString()
    val ranges = listOf("这个月", "上个月", "今年", "全部", "收藏")

    fun export() {
        exporting = true
        msg = ""
        scope.launch {
            try {
                val (from, to) = when (range) {
                    0 -> thisMonth to thisMonth
                    1 -> lastMonth to lastMonth
                    2 -> "$year-01" to "$year-12"
                    else -> null to null
                }
                val f = repo.export(from, to, range == 4, orig)
                val uri = FileProvider.getUriForFile(context, context.packageName + ".files", f)
                context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("application/zip").putExtra(Intent.EXTRA_STREAM, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), "导出收据"))
            } catch (e: ApiError) {
                msg = e.message ?: "导出失败"
            } finally {
                exporting = false
            }
        }
    }

    Column(Modifier.fillMaxSize()) {
        TopBar("设置", onBack)
        Notice(msg)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
            Section("导出并分享")
            Column(Modifier.padding(horizontal = 16.dp)) {
                FlowRow { ranges.forEachIndexed { i, t -> Chip(t, range == i) { range = i } } }
                Toggle("包含原图", orig) { orig = it }
                Text("宿主现做一个 zip：图片按月份分文件夹，加一份 Excel 能直接开的 receipts.csv。用系统分享存到文件、网盘或发给别人。", color = Muted, fontSize = 13.sp)
                PrimaryButton(if (exporting) "正在导出…" else "导出并分享", Modifier.fillMaxWidth().padding(vertical = 8.dp), enabled = !exporting) { export() }
            }

            Section("宿主")
            Column(Modifier.padding(horizontal = 16.dp)) {
                Text(p.host, fontSize = 15.sp)
                Text(if (repo.api.viaLan) "现在走家里的局域网直连" else "现在走外网地址", color = Muted, fontSize = 13.sp)
                Toggle("在家时走局域网直连", useLan) {
                    useLan = it
                    p.useLan = it
                    repo.api.networkChanged()
                }
                Text("上次同步 " + stamp(p.lastSync) + if (repo.store.pendingOps > 0) " · 还有 ${repo.store.pendingOps} 条修改等着交给宿主" else "", color = Muted, fontSize = 13.sp)
            }

            Section("上传")
            Column(Modifier.padding(horizontal = 16.dp)) {
                Text("画质（长边像素）", fontSize = 15.sp)
                FlowRow(Modifier.padding(top = 6.dp)) {
                    for ((v, t) in listOf(1600 to "省空间 1600", 2000 to "标准 2000", 2800 to "清楚 2800")) Chip(t, edge == v) { edge = v; p.longEdge = v }
                }
                Toggle("原图只在 Wi-Fi 下传", wifiOrig) { wifiOrig = it; p.origWifiOnly = it }
                Text("要不要留原图在宿主面板的收据夹设置里定。", color = Muted, fontSize = 13.sp)
            }

            Section("缓存")
            Column(Modifier.padding(horizontal = 16.dp)) {
                Text("普通缓存 " + mb(usage.normal) + " / 上限 $cache MB（满了先删最久没看的）", fontSize = 15.sp)
                FlowRow(Modifier.padding(top = 6.dp)) {
                    for (v in listOf(200, 500, 1000, 2000)) Chip("$v MB", cache == v) { cache = v; p.cacheMB = v }
                }
                Text("收藏 ${usage.favCount} 张 · " + mb(usage.fav) + "，不算进上限，不会被清" + if (usage.missingFav > 0) "（${usage.missingFav} 张联网后下载）" else "", fontSize = 15.sp)
                SecondaryButton("清空普通缓存", Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
                    scope.launch {
                        repo.store.clearCache()
                        msg = "清好了，收藏的没动"
                    }
                }
            }

            Section("断开")
            Column(Modifier.padding(horizontal = 16.dp)) {
                Text("断开后手机上的收据、缓存和还没传完的照片都会删掉（宿主上的不受影响）。也要在宿主面板“设备”页把这台手机解除配对。", color = Muted, fontSize = 13.sp)
                SecondaryButton("断开这台宿主", Modifier.fillMaxWidth().padding(vertical = 8.dp)) { leave = true }
                Text("收据夹客户端 " + BuildConfig.VERSION_NAME, color = Muted, fontSize = 12.sp, modifier = Modifier.padding(vertical = 12.dp))
            }
        }
    }

    if (leave) AlertDialog(
        onDismissRequest = { leave = false },
        title = { Text("断开这台宿主？") },
        text = { Text(if (repo.store.queue.value.isNotEmpty()) "还有 ${repo.store.queue.value.size} 张没传完，断开后就没了。" else "手机上的收据和缓存会删掉，宿主上的不受影响。") },
        confirmButton = {
            TextButtonPlain("断开", {
                leave = false
                scope.launch {
                    repo.store.wipe()
                    p.forget()
                    onLeft()
                }
            })
        },
        dismissButton = { TextButtonPlain("取消", { leave = false }) },
    )
}

@Composable
fun Toggle(text: String, value: Boolean, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(text, fontSize = 15.sp, modifier = Modifier.weight(1f))
        Switch(value, onChange, colors = SwitchDefaults.colors(checkedTrackColor = Ink))
    }
}

fun mb(n: Long): String = when {
    n >= 10 * 1048576 -> "${n / 1048576} MB"
    n >= 1048576 -> String.format("%.1f MB", n / 1048576.0)
    else -> "${(n + 1023) / 1024} KB"
}
