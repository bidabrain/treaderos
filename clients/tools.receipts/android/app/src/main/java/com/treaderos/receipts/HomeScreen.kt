// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.launch

private val WEEK = "日一二三四五六"

fun weekday(day: String): String = runCatching {
    val c = java.util.Calendar.getInstance()
    c.time = java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.CHINA).parse(day)!!
    "周" + WEEK[c.get(java.util.Calendar.DAY_OF_WEEK) - 1]
}.getOrDefault("")

/** 列表：顶上是等待上传的，下面按月份；可以只看收藏。/ The list: pending uploads on top, then by month; can show
 *  favorites only. */
@OptIn(kotlinx.coroutines.FlowPreview::class)
@Composable
fun HomeScreen(repo: Repo, go: (Screen) -> Unit) {
    val receipts by repo.store.receipts.collectAsState()
    val queue by repo.store.queue.collectAsState()
    val status by repo.status.collectAsState()
    val syncing by repo.syncing.collectAsState()
    val pics by repo.store.picturesVersion.collectAsState()
    var favOnly by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()
    LaunchedEffect(Unit) { repo.sync() }

    val shown = if (favOnly) receipts.filter { it.fav } else receipts
    val months = shown.groupBy { it.month }
    // 滚到哪取到哪的缩略图。/ Thumbnails for what is in view.
    LaunchedEffect(shown) {
        snapshotFlow { listState.layoutInfo.visibleItemsInfo.mapNotNull { it.key as? String } }
            .debounce(300)
            .collect { keys -> repo.fetchThumbs(keys.filter { !it.startsWith("#") && !it.startsWith("q:") }) }
    }

    Column(Modifier.fillMaxSize()) {
        TopBar("收据夹", null) {
            TextButtonPlain(if (syncing) "同步中…" else "同步", { scope.launch { repo.sync() } }, enabled = !syncing)
            TextButtonPlain("设置", { go(Screen.Settings) })
        }
        Notice(status)
        Row(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
            Chip("全部 ${receipts.size}", !favOnly) { favOnly = false }
            Chip("收藏 ${receipts.count { it.fav }}", favOnly) { favOnly = true }
        }
        LazyColumn(Modifier.weight(1f), state = listState) {
            if (queue.isNotEmpty()) {
                item(key = "#queue") { Section("等待上传 ${queue.size} 张" + if (repo.prefs.origWifiOnly) "（原图等连上 Wi-Fi 再传）" else "") }
                items(queue, key = { "q:" + it.cid }) { s -> ShotRow(repo, s) }
            }
            if (shown.isEmpty() && queue.isEmpty()) item(key = "#empty") {
                Text(
                    if (favOnly) "还没有收藏。收据详情里点“收藏”：收藏的会一直留在手机上，不会被自动清掉。"
                    else if (syncing) "正在从宿主取收据…" else "还没有收据。点下面的“拍收据”。",
                    color = Muted, modifier = Modifier.padding(24.dp),
                )
            }
            for ((m, list) in months) {
                item(key = "#m$m") { Section(monthName(m) + " · ${list.size} 张 · " + money(list.sumOf { it.amount ?: 0.0 })) }
                items(list, key = { it.id }) { r -> ReceiptRow(repo, r, pics) { go(Screen.Detail(r.id)) } }
            }
            item(key = "#foot") {
                Text("上次同步 " + stamp(repo.prefs.lastSync) + if (repo.api.viaLan) " · 局域网直连" else "", color = Muted, fontSize = 12.sp, modifier = Modifier.padding(16.dp))
            }
        }
        Box(Modifier.fillMaxWidth().padding(12.dp)) {
            PrimaryButton("拍收据", Modifier.fillMaxWidth()) { go(Screen.Camera) }
        }
    }
}

@Composable
fun Thumb(file: java.io.File, version: Int) {
    val img = rememberPicture(file, 200, version)
    Box(Modifier.size(width = 48.dp, height = 64.dp).clip(RoundedCornerShape(4.dp)).background(Soft)) {
        if (img != null) Image(img, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop, alignment = Alignment.TopCenter)
    }
}

@Composable
fun ReceiptRow(repo: Repo, r: Receipt, pics: Int, onClick: () -> Unit) {
    val file = repo.store.thumbFile(r.id).takeIf { it.exists() } ?: repo.store.imgFile(r.id)
    Row(Modifier.fillMaxWidth().clickableNoRipple(onClick).padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Thumb(file, pics)
        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
            Text((if (r.fav) "★ " else "") + r.shop.ifEmpty { r.tag.ifEmpty { "收据" } }, fontSize = 16.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(r.day.drop(5) + " " + weekday(r.day) + (if (r.tag.isNotEmpty()) " · " + r.tag else "") + (if (r.note.isNotEmpty()) " · " + r.note else ""),
                color = Muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Text(money(r.amount), fontSize = 15.sp)
    }
    HorizontalDivider(Modifier.padding(start = 76.dp), color = Line)
}

@Composable
fun ShotRow(repo: Repo, s: Shot) {
    val scope = rememberCoroutineScope()
    var ask by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Thumb(repo.store.cleanFile(s.cid), 0)
        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
            Text(s.meta.optString("shop").ifEmpty { s.meta.optString("tag").ifEmpty { "收据" } }, fontSize = 16.sp, fontWeight = FontWeight.Bold, maxLines = 1)
            Text(
                when {
                    s.error.isNotEmpty() -> "宿主没收：" + s.error
                    s.state == "orig" -> "已传，原图等 Wi-Fi"
                    else -> "等待上传"
                },
                color = Muted, fontSize = 13.sp, maxLines = 2,
            )
        }
        if (s.error.isNotEmpty()) TextButtonPlain(if (ask) "确定扔掉" else "扔掉", {
            if (ask) scope.launch { repo.store.dropShot(s.cid) } else ask = true
        })
        else Text(money(s.meta.optDouble("amount").takeIf { !it.isNaN() }), fontSize = 15.sp)
    }
    Spacer(Modifier.width(1.dp))
}
