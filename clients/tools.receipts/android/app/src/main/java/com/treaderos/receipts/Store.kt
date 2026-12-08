// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.zip.ZipInputStream

/** 一张收据（宿主索引里的一条）。/ One receipt (an entry of the host index). */
data class Receipt(
    val id: String, val at: String, val shop: String, val amount: Double?, val tag: String, val note: String,
    val pay: String, val fav: Boolean, val pages: Int, val from: String,
) {
    val month: String get() = at.take(7)
    val day: String get() = at.take(10)
    val time: String get() = at.drop(11).take(5)

    fun json(): JSONObject = JSONObject().put("id", id).put("at", at).put("shop", shop).put("amount", amount ?: JSONObject.NULL)
        .put("tag", tag).put("note", note).put("pay", pay).put("fav", fav).put("pages", pages).put("from", from)

    companion object {
        fun of(j: JSONObject) = Receipt(
            j.getString("id"), j.optString("at"), j.optString("shop"),
            if (j.isNull("amount") || !j.has("amount")) null else j.optDouble("amount"),
            j.optString("tag"), j.optString("note"), j.optString("pay"), j.optBoolean("fav"), j.optInt("pages", 1),
            j.optString("from"),
        )
    }
}

/** 等着上传的一张（拍了还没传完）。/ A shot waiting to upload. */
data class Shot(
    val cid: String, val meta: JSONObject, val state: String, val id: String = "", val error: String = "",
    val t: Long = System.currentTimeMillis(),
) {
    fun json(): JSONObject = JSONObject().put("cid", cid).put("meta", meta).put("state", state).put("id", id)
        .put("error", error).put("t", t)

    companion object {
        fun of(j: JSONObject) = Shot(j.getString("cid"), j.optJSONObject("meta") ?: JSONObject(), j.optString("state", "clean"),
            j.optString("id"), j.optString("error"), j.optLong("t"))
    }
}

// 手机上的数据：索引（宿主那份的副本）、上传队列、离线做的修改、图片缓存。宿主是正本，这里清掉都能再同步回来——
// 只有还没传完的照片例外，宿主确认收到之前一张都不删。
// Data on the phone: the index (a copy of the host's), the upload queue, edits made offline and the picture cache. The
// host holds the real copy and everything here can be synced back, except shots not yet uploaded: none is deleted
// before the host confirms it.
class Store(private val context: Context, private val prefs: Prefs) {
    private val dir = File(context.filesDir, "receipts").apply { mkdirs() }
    val shotDir = File(dir, "shots").apply { mkdirs() }
    private val imgDir = File(dir, "img").apply { mkdirs() }
    private val thumbDir = File(context.cacheDir, "thumb").apply { mkdirs() }
    val shareDir = File(context.cacheDir, "share").apply { mkdirs() }
    private val lock = Mutex()

    private val index = linkedMapOf<String, JSONObject>()
    private val shots = mutableListOf<Shot>()
    private val ops = mutableListOf<JSONObject>()
    private val imgs = mutableMapOf<String, Pair<Long, Long>>()

    private val _receipts = MutableStateFlow<List<Receipt>>(emptyList())
    val receipts: StateFlow<List<Receipt>> = _receipts
    private val _shots = MutableStateFlow<List<Shot>>(emptyList())
    val queue: StateFlow<List<Shot>> = _shots
    /** 每次图片缓存变了加一，界面据此重读缩略图。/ Bumped whenever the picture cache changes, so the UI rereads. */
    val picturesVersion = MutableStateFlow(0)

    init {
        read("index.json")?.let { a -> for (i in 0 until a.length()) a.getJSONObject(i).let { index[it.getString("id")] = it } }
        read("shots.json")?.let { a -> for (i in 0 until a.length()) shots.add(Shot.of(a.getJSONObject(i))) }
        read("ops.json")?.let { a -> for (i in 0 until a.length()) ops.add(a.getJSONObject(i)) }
        read("imgs.json")?.let { a -> for (i in 0 until a.length()) a.getJSONArray(i).let { imgs[it.getString(0)] = it.getLong(1) to it.getLong(2) } }
        publish()
    }

    private fun read(name: String): JSONArray? = try {
        JSONArray(File(dir, name).readText())
    } catch (e: Exception) {
        null
    }

    private fun write(name: String, a: JSONArray) {
        val f = File(dir, "$name.tmp")
        f.writeText(a.toString())
        f.renameTo(File(dir, name))
    }

    private fun publish() {
        _receipts.value = index.values.map { Receipt.of(it) }.sortedByDescending { it.at }
        _shots.value = shots.toList()
    }

    private fun saveIndex() = write("index.json", JSONArray(index.values.toList()))
    private fun saveShots() = write("shots.json", JSONArray(shots.map { it.json() }))
    private fun saveOps() = write("ops.json", JSONArray(ops))
    private fun saveImgs() = write("imgs.json", JSONArray(imgs.map { (k, v) -> JSONArray().put(k).put(v.first).put(v.second) }))

    fun receipt(id: String): Receipt? = index[id]?.let { Receipt.of(it) }

    // ---- 同步 / Sync ----

    /** 并进一页 list 的结果，返回要下载的新收藏。/ Merge one list page; returns new favorites to download. */
    suspend fun applyPage(page: JSONObject): SyncLogic.Result = lock.withLock {
        val r = SyncLogic.apply(index, page)
        for (id in r.gone) dropPictures(id)
        val now = System.currentTimeMillis()
        for (id in r.unFavs) imgs[id]?.let { imgs[id] = now to it.second }   // 按刚看过回普通缓存 / As just viewed
        if (r.reset) for (id in imgs.keys.toList()) if (id !in index) dropPictures(id)
        page.optJSONArray("tags")?.let { a -> if (a.length() > 0) prefs.tags = (0 until a.length()).map { a.getString(it) } }
        saveIndex()
        saveImgs()
        publish()
        r
    }

    suspend fun clearIndex() = lock.withLock {
        index.clear()
        saveIndex()
        publish()
    }

    /** 本地先改一条（收藏、编辑），宿主回来的那条也用这个。/ Apply one entry locally (favorite, edit), also the one the
     *  host returns. */
    suspend fun put(j: JSONObject) = lock.withLock {
        index[j.getString("id")] = j
        saveIndex()
        publish()
    }

    suspend fun setFav(id: String, fav: Boolean) = lock.withLock {
        val j = index[id] ?: return@withLock
        j.put("fav", fav)
        if (!fav) imgs[id]?.let { imgs[id] = System.currentTimeMillis() to it.second }
        saveIndex()
        saveImgs()
        publish()
    }

    suspend fun removeLocal(id: String) = lock.withLock {
        index.remove(id)
        dropPictures(id)
        saveIndex()
        saveImgs()
        publish()
    }

    // ---- 离线做的修改 / Edits made offline ----

    suspend fun addOp(id: String, fields: JSONObject) = lock.withLock {
        ops.removeAll { it.optString("id") == id && it.optJSONObject("fields")?.keys()?.asSequence()?.toSet() == fields.keys().asSequence().toSet() }
        ops.add(JSONObject().put("id", id).put("fields", fields))
        saveOps()
    }

    suspend fun firstOp(): JSONObject? = lock.withLock { ops.firstOrNull() }
    suspend fun dropOp() = lock.withLock {
        if (ops.isNotEmpty()) ops.removeAt(0)
        saveOps()
    }

    val pendingOps: Int get() = ops.size

    // ---- 上传队列 / Upload queue ----

    fun cleanFile(cid: String) = File(shotDir, "$cid.jpg")
    fun origFile(cid: String) = File(shotDir, "$cid.orig.jpg")

    /** 拍好一张：处理后的图（必须）和原图（可选）写进私有目录，排进队列。/ A new shot: processed picture (required) and
     *  original (optional) into the private folder, then queued. */
    suspend fun addShot(clean: Bitmap, orig: Bitmap?, meta: JSONObject): Shot = lock.withLock {
        val cid = UUID.randomUUID().toString()
        writeJpeg(clean, cleanFile(cid), 88)
        if (orig != null) writeJpeg(orig, origFile(cid), 90)
        val s = Shot(cid, meta, "clean")
        shots.add(s)
        saveShots()
        publish()
        s
    }

    suspend fun pendingShots(): List<Shot> = lock.withLock { shots.toList() }

    suspend fun updateShot(s: Shot) = lock.withLock {
        val i = shots.indexOfFirst { it.cid == s.cid }
        if (i >= 0) shots[i] = s
        saveShots()
        publish()
    }

    /** 宿主确认收到：处理后的图挪进图片缓存（就是宿主那张），原图删掉，从队列里拿掉。/ Confirmed by the host: the
     *  processed picture moves into the picture cache (it is the host's copy), the original goes, the shot leaves. */
    suspend fun finishShot(s: Shot) = lock.withLock {
        val clean = cleanFile(s.cid)
        if (s.id.isNotEmpty() && clean.exists()) {
            val dest = imgFile(s.id)
            if (!clean.renameTo(dest)) {
                clean.copyTo(dest, true)
                clean.delete()
            }
            imgs[s.id] = System.currentTimeMillis() to dest.length()
            makeThumb(s.id, dest)
        }
        clean.delete()
        origFile(s.cid).delete()
        shots.removeAll { it.cid == s.cid }
        saveShots()
        saveImgs()
        evictLocked()
        publish()
        picturesVersion.value++
    }

    suspend fun dropShot(cid: String) = lock.withLock {
        cleanFile(cid).delete()
        origFile(cid).delete()
        shots.removeAll { it.cid == cid }
        saveShots()
        publish()
    }

    // ---- 图片缓存 / Picture cache ----

    fun imgFile(id: String) = File(imgDir, "$id.jpg")
    fun thumbFile(id: String) = File(thumbDir, "$id.jpg")
    fun hasImage(id: String) = imgFile(id).exists()

    suspend fun touch(id: String) = lock.withLock {
        imgs[id]?.let {
            imgs[id] = System.currentTimeMillis() to it.second
            saveImgs()
        }
    }

    /** 下载好一张整图后记账、做缩略图、超额清理。/ Account for a downloaded picture, thumbnail it and evict. */
    suspend fun addedImage(id: String) = lock.withLock {
        val f = imgFile(id)
        if (!f.exists()) return@withLock
        imgs[id] = System.currentTimeMillis() to f.length()
        if (!thumbFile(id).exists()) makeThumb(id, f)
        saveImgs()
        evictLocked()
        picturesVersion.value++
    }

    /** 一包缩略图（宿主 thumbs 打的 zip）解开放进缩略图缓存。/ Unpack a thumbnail zip from the host's thumbs. */
    fun unpackThumbs(zip: File) {
        ZipInputStream(zip.inputStream()).use { z ->
            while (true) {
                val e = z.nextEntry ?: break
                val name = e.name.substringAfterLast('/')
                if (!Regex("^[\\w.-]{1,51}\\.jpg$").matches(name)) continue
                File(thumbDir, name).outputStream().use { z.copyTo(it) }
            }
        }
        picturesVersion.value++
    }

    private fun favIds(): Set<String> = index.filterValues { it.optBoolean("fav") }.keys

    private fun evictLocked() {
        for (id in SyncLogic.evict(imgs, favIds(), prefs.cacheMB * 1048576L)) {
            imgFile(id).delete()
            imgs.remove(id)
        }
        saveImgs()
    }

    private fun dropPictures(id: String) {
        imgFile(id).delete()
        thumbFile(id).delete()
        imgs.remove(id)
        picturesVersion.value++
    }

    data class Usage(val normal: Long, val fav: Long, val favCount: Int, val missingFav: Int)

    fun usage(): Usage {
        val favs = favIds()
        var normal = 0L
        var fav = 0L
        for ((id, v) in imgs) if (id in favs) fav += v.second else normal += v.second
        return Usage(normal, fav, favs.size, favs.count { !imgFile(it).exists() })
    }

    /** 清空普通缓存（收藏的不动）。/ Clear the normal cache (favorites stay). */
    suspend fun clearCache() = lock.withLock {
        val favs = favIds()
        for (id in imgs.keys.toList()) if (id !in favs) {
            imgFile(id).delete()
            imgs.remove(id)
        }
        thumbDir.listFiles()?.forEach { it.delete() }
        saveImgs()
        picturesVersion.value++
    }

    fun missingFavs(): List<String> = favIds().filter { !imgFile(it).exists() }

    fun missingThumbs(ids: List<String>): List<String> = ids.filter { !thumbFile(it).exists() && !imgFile(it).exists() }

    /** 断开宿主：全部清掉（还没传完的照片也一样，调用前要确认）。/ Leave the host: everything goes (unsent shots too;
     *  confirm first). */
    suspend fun wipe() = lock.withLock {
        index.clear()
        shots.clear()
        ops.clear()
        imgs.clear()
        dir.listFiles()?.forEach { it.deleteRecursively() }
        shotDir.mkdirs()
        imgDir.mkdirs()
        thumbDir.listFiles()?.forEach { it.delete() }
        publish()
    }

    private fun makeThumb(id: String, src: File) {
        try {
            val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(src.path, opts)
            var sample = 1
            while (opts.outWidth / (sample * 2) >= 300) sample *= 2
            val b = BitmapFactory.decodeFile(src.path, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return
            val w = 300
            val h = (b.height * w / b.width).coerceAtLeast(1)
            val scaled = Bitmap.createScaledBitmap(b, w, h, true)
            val top = Bitmap.createBitmap(scaled, 0, 0, w, minOf(h, 400))
            writeJpeg(top, thumbFile(id), 80)
        } catch (e: Exception) {
            // 缩略图做不出来就等宿主那份。/ Without one, wait for the host's.
        }
    }

    companion object {
        fun writeJpeg(b: Bitmap, f: File, q: Int) {
            val tmp = File(f.path + ".tmp")
            tmp.outputStream().use { b.compress(Bitmap.CompressFormat.JPEG, q, it) }
            tmp.renameTo(f)
        }
    }
}
