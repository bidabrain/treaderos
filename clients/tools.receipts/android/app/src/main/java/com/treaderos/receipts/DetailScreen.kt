// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.content.Intent
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.File

/** 一张收据：大图、信息（点了改）、收藏、分享、删除。/ One receipt: the picture, fields (tap to edit), favorite, share,
 *  remove. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DetailScreen(repo: Repo, id: String, onBack: () -> Unit) {
    val receipts by repo.store.receipts.collectAsState()
    val pics by repo.store.picturesVersion.collectAsState()
    val r = receipts.firstOrNull { it.id == id }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var msg by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<Pair<String, String>?>(null) }
    var confirmDelete by remember { mutableStateOf(false) }
    if (r == null) {
        LaunchedEffect(Unit) { onBack() }
        return
    }
    LaunchedEffect(id) {
        if (!repo.store.hasImage(id)) {
            loading = true
            try {
                repo.fetchImage(id)
            } catch (e: ApiError) {
                msg = "取不到大图：" + e.message
            }
            loading = false
        } else repo.store.touch(id)
    }
    val img = rememberPicture(repo.store.imgFile(id), 1600, pics)

    fun share() {
        val f = repo.store.imgFile(id)
        if (!f.exists()) return
        val out = File(repo.store.shareDir, niceName(r) + ".jpg")
        f.copyTo(out, true)
        val uri = FileProvider.getUriForFile(context, context.packageName + ".files", out)
        context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("image/jpeg").putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), "分享收据"))
    }

    Column(Modifier.fillMaxSize()) {
        TopBar(r.shop.ifEmpty { "收据" }, onBack) {
            TextButtonPlain(if (r.fav) "★ 已收藏" else "☆ 收藏", { scope.launch { msg = repo.setFav(id, !r.fav) } })
        }
        Notice(msg)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
            Box(Modifier.fillMaxWidth().heightIn(min = 240.dp).background(Soft), contentAlignment = Alignment.Center) {
                when {
                    img != null -> Image(img, r.shop, Modifier.fillMaxWidth(), contentScale = ContentScale.FillWidth)
                    loading -> CircularProgressIndicator(color = Ink, modifier = Modifier.padding(40.dp))
                    else -> Text("没有图", color = Muted, modifier = Modifier.padding(40.dp))
                }
            }
            Field("金额", money(r.amount)) { editing = "amount" to (r.amount?.toString() ?: "") }
            Field("日期", r.at.take(16).replace('T', ' ') + " " + weekday(r.day)) { editing = "at" to r.at.take(16).replace('T', ' ') }
            Field("商家", r.shop.ifEmpty { "（没写）" }) { editing = "shop" to r.shop }
            Field("标签", r.tag.ifEmpty { "（无）" }) { editing = "tag" to r.tag }
            Field("付款方式", r.pay.ifEmpty { "（没写）" }) { editing = "pay" to r.pay }
            Field("备注", r.note.ifEmpty { "（无）" }) { editing = "note" to r.note }
            Field("来源", r.from.ifEmpty { "手机" } + " · " + if (r.fav) "收藏，一直留在手机上" else "缓存，空间不够时会清（宿主上一直有）", null)
        }
        Row(Modifier.fillMaxWidth().padding(12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            SecondaryButton("删除", Modifier.weight(1f)) { confirmDelete = true }
            PrimaryButton("分享图片", Modifier.weight(1f), enabled = img != null) { share() }
        }
    }

    editing?.let { (key, value) ->
        var v by remember(key) { mutableStateOf(value) }
        val label = mapOf("amount" to "金额", "at" to "日期（2026-12-02 18:03）", "shop" to "商家", "tag" to "标签", "pay" to "付款方式", "note" to "备注")[key] ?: key
        AlertDialog(
            onDismissRequest = { editing = null },
            title = { Text("改" + label.substringBefore('（')) },
            text = {
                Column {
                    OutlinedTextField(v, { v = it }, Modifier.fillMaxWidth(), label = { Text(label) }, singleLine = key != "note")
                    val choices = when (key) {
                        "tag" -> repo.prefs.tags
                        "pay" -> PAYS
                        else -> emptyList()
                    }
                    if (choices.isNotEmpty()) FlowRow(Modifier.padding(top = 8.dp)) { for (c in choices) Chip(c, v == c) { v = c } }
                }
            },
            confirmButton = {
                TextButtonPlain("保存", {
                    editing = null
                    scope.launch {
                        val f = JSONObject()
                        if (key == "amount") f.put(key, v.trim().ifEmpty { null } ?: JSONObject.NULL) else f.put(key, v.trim())
                        msg = repo.edit(id, f)
                    }
                })
            },
            dismissButton = { TextButtonPlain("取消", { editing = null }) },
        )
    }
    if (confirmDelete) AlertDialog(
        onDismissRequest = { confirmDelete = false },
        title = { Text("删掉这张收据？") },
        text = { Text("宿主上的图和原图都删，设备同步时也删，找不回来。") },
        confirmButton = {
            TextButtonPlain("删除", {
                confirmDelete = false
                scope.launch {
                    msg = repo.remove(id)
                    if (repo.store.receipt(id) == null) onBack()
                }
            })
        },
        dismissButton = { TextButtonPlain("取消", { confirmDelete = false }) },
    )
}

@Composable
fun Field(label: String, value: String, onClick: (() -> Unit)?) {
    Row(Modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickableNoRipple(onClick) else Modifier).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Text(label, color = Muted, fontSize = 14.sp, modifier = Modifier.weight(0.3f))
        Text(value + if (onClick != null) "  ›" else "", fontSize = 15.sp, modifier = Modifier.weight(0.7f))
    }
    HorizontalDivider(Modifier.padding(horizontal = 16.dp), color = Line)
}

fun niceName(r: Receipt): String =
    listOf(r.day, r.shop.ifEmpty { r.tag.ifEmpty { "收据" } }, r.amount?.let { String.format("%.2f", it) } ?: "")
        .filter { it.isNotEmpty() }.joinToString(" ").replace(Regex("[\\\\/:*?\"<>|]"), "_").take(80)
