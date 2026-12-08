// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

// 手机这边的事都在这里：同步、上传队列、收藏、修改、删除、取图、导出。界面只调这里。
// Everything the phone does: sync, the upload queue, favorites, edits, removal, fetching pictures, export. The UI
// only calls into here.
class Repo(private val context: Context, val prefs: Prefs, val api: Api, val store: Store) {
    /** 顶上的一行状态（空是没事）。/ The status line at the top (empty when all is well). */
    val status = MutableStateFlow("")
    val syncing = MutableStateFlow(false)
    private val syncLock = Mutex()
    private val uploadLock = Mutex()

    fun unmetered(): Boolean {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return false
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    }

    /** 排一次上传（有网就跑，失败按退避重试）。/ Schedule an upload run (runs when online, backing off on failure). */
    fun kick(wifiOnly: Boolean = false) {
        val req = OneTimeWorkRequestBuilder<UploadWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(if (wifiOnly) "upload-wifi" else "upload", ExistingWorkPolicy.REPLACE, req)
    }

    // ---- 同步 / Sync ----

    /** 先把离线的修改交给宿主，再按序号要增量；新收藏的在后台下载。/ Hand over offline edits, then fetch changes by
     *  seq; new favorites download in the background. */
    suspend fun sync(): Boolean = syncLock.withLock {
        if (!prefs.paired) return false
        syncing.value = true
        try {
            flushOps()
            if (prefs.since == 0L) store.clearIndex()
            while (true) {
                val page = api.call("list", JSONObject().put("since", prefs.since))
                store.applyPage(page)
                prefs.since = page.optLong("cursor", prefs.since)
                if (!page.optBoolean("more")) break
            }
            prefs.lastSync = System.currentTimeMillis()
            status.value = ""
            fetchFavs()
            true
        } catch (e: ApiError) {
            status.value = e.message ?: "同步失败"
            false
        } finally {
            syncing.value = false
        }
    }

    private suspend fun flushOps() {
        while (true) {
            val op = store.firstOp() ?: break
            try {
                val args = JSONObject(op.getJSONObject("fields").toString()).put("id", op.getString("id"))
                api.call("update", args)
            } catch (e: ApiError) {
                if (e.offline) throw e
                // 宿主拒了（比如这张已经删掉了）：丢掉这条修改。/ Refused by the host (say already removed): drop it.
            }
            store.dropOp()
        }
    }

    /** 收藏的都要在手机上：没下载的补上。/ Every favorite belongs on the phone: fetch missing ones. */
    suspend fun fetchFavs() {
        for (id in store.missingFavs()) {
            try {
                fetchImage(id)
            } catch (e: ApiError) {
                if (e.offline) return
            }
        }
    }

    suspend fun fetchImage(id: String): File {
        val f = store.imgFile(id)
        if (f.exists()) {
            store.touch(id)
            return f
        }
        val r = api.call("image", JSONObject().put("id", id))
        api.download(r.getJSONObject("blob"), f)
        store.addedImage(id)
        return f
    }

    /** 列表上看得到的缩略图：没有的 8 张一批取。/ Thumbnails in view: missing ones in batches of 8. */
    suspend fun fetchThumbs(ids: List<String>) {
        val need = store.missingThumbs(ids)
        for (chunk in need.chunked(8)) {
            try {
                val r = api.call("thumbs", JSONObject().put("ids", JSONArray(chunk)))
                val blob = r.optJSONObject("blob") ?: continue
                val tmp = File(context.cacheDir, "thumbs.zip")
                api.download(blob, tmp)
                store.unpackThumbs(tmp)
                tmp.delete()
            } catch (e: ApiError) {
                return
            }
        }
    }

    // ---- 修改 / Edits ----

    /** 收藏或取消：本地马上改，宿主那边连不上就排着。/ Favorite or not: local at once, queued if the host is away. */
    suspend fun setFav(id: String, fav: Boolean): String {
        store.setFav(id, fav)
        return try {
            api.call("update", JSONObject().put("id", id).put("fav", fav))
            if (fav) try {
                fetchImage(id)
            } catch (e: ApiError) {
                // 下次同步再补。/ Fetched on the next sync.
            }
            if (fav) "收藏了，图会一直留在手机上" else "取消收藏了"
        } catch (e: ApiError) {
            if (!e.offline) return e.message ?: ""
            store.addOp(id, JSONObject().put("fav", fav))
            "连不上宿主，联网后再告诉宿主"
        }
    }

    /** 改信息：连得上直接改，连不上先本地改、排着。/ Edit fields: straight to the host, or locally and queued. */
    suspend fun edit(id: String, fields: JSONObject): String {
        return try {
            val r = api.call("update", JSONObject(fields.toString()).put("id", id))
            r.optJSONObject("item")?.let { store.put(it) }
            "改好了"
        } catch (e: ApiError) {
            if (!e.offline) return e.message ?: ""
            val j = store.receipt(id)?.json() ?: return "这张已经没有了"
            for (k in fields.keys()) j.put(k, fields.get(k))
            store.put(j)
            store.addOp(id, fields)
            "连不上宿主，先改在手机上，联网后再交给宿主"
        }
    }

    /** 删除要连得上宿主（删了找不回来，不排队）。/ Removal needs the host (it cannot be undone, so it never queues). */
    suspend fun remove(id: String): String = try {
        api.call("remove", JSONObject().put("id", id))
        store.removeLocal(id)
        "删掉了"
    } catch (e: ApiError) {
        if (e.offline) "要连上宿主才能删：" + e.message else e.message ?: ""
    }

    /** 导出：宿主现做一个 zip，下载到分享目录。/ Export: the host makes a zip, downloaded into the share folder. */
    suspend fun export(from: String?, to: String?, fav: Boolean, orig: Boolean): File {
        val args = JSONObject().put("fav", fav).put("orig", orig)
        if (from != null) args.put("from", from)
        if (to != null) args.put("to", to)
        val r = api.call("exportZip", args)
        store.shareDir.listFiles()?.forEach { it.delete() }
        val f = File(store.shareDir, r.optString("name", "收据.zip").replace(Regex("[\\\\/:*?\"<>|]"), "_"))
        api.download(r.getJSONObject("blob"), f)
        return f
    }

    // ---- 上传 / Upload ----

    /** 队列里的一张张传：先传处理后的图拿到 id，宿主要原图（而且网络允许）再传原图。返回还有没有要等 Wi-Fi 的。
     *  Upload the queue one by one: the processed picture first (giving the id), then the original if the host wants
     *  it and the network allows. Returns whether some wait for Wi-Fi. */
    suspend fun uploadAll(): Boolean = uploadLock.withLock {
        var waitWifi = false
        var any = false
        for (s0 in store.pendingShots()) {
            var s = s0
            try {
                if (s.state == "clean") {
                    val t = api.call("newUpload", JSONObject().put("cid", s.cid).put("kind", "clean").put("meta", s.meta))
                    val id: String
                    val wantOrig: Boolean
                    if (t.optBoolean("exists")) {
                        id = t.getString("id")
                        wantOrig = t.optBoolean("wantOrig")
                    } else {
                        api.upload(t.getString("path"), store.cleanFile(s.cid))
                        // 宿主的上传接口只回一句话，不带 id：用同一个 cid 再问一次（这次是“已经收过”，带 id）。
                        // The host's upload endpoint answers with a message only, no id: ask again with the same cid
                        // (now "already received", with the id).
                        id = api.call("newUpload", JSONObject().put("cid", s.cid).put("kind", "clean").put("meta", s.meta)).optString("id")
                        wantOrig = t.optBoolean("wantOrig")
                    }
                    s = s.copy(id = id, state = if (wantOrig && store.origFile(s.cid).exists()) "orig" else "done", error = "")
                    store.updateShot(s)
                    any = true
                }
                if (s.state == "orig") {
                    if (prefs.origWifiOnly && !unmetered()) {
                        waitWifi = true
                        continue
                    }
                    val t = api.call("newUpload", JSONObject().put("cid", s.cid).put("kind", "orig"))
                    if (!t.optBoolean("skip")) api.upload(t.getString("path"), store.origFile(s.cid))
                    s = s.copy(state = "done")
                }
                if (s.state == "done") store.finishShot(s)
            } catch (e: ApiError) {
                if (e.offline || e.status == 401) {
                    status.value = e.message ?: ""
                    throw e
                }
                // 口令过期（410）：下次从头传这一张。/ Token expired (410): this shot starts over next time.
                if (e.status == 410) continue
                // 宿主拒了这一张（比如图坏了）：记下原因，留着让人决定。/ The host refused this one (a broken picture,
                // say): note why and keep it for the user to decide.
                store.updateShot(s.copy(error = e.message ?: "宿主不收"))
            }
        }
        if (any) sync()
        waitWifi
    }
}

/** WorkManager 跑的上传：有网就传，断了按退避重试；原图等 Wi-Fi 的另排一次。/ The WorkManager upload: runs when
 *  online, retries with backoff; originals waiting for Wi-Fi get their own run. */
class UploadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val repo = (applicationContext as ReceiptsApp).repo
        return try {
            val waitWifi = repo.uploadAll()
            if (waitWifi) repo.kick(wifiOnly = true)
            Result.success()
        } catch (e: ApiError) {
            if (e.status == 401) Result.failure() else Result.retry()
        }
    }
}
