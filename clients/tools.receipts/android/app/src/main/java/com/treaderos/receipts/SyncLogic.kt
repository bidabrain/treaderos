// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import org.json.JSONObject

// 把宿主 list({since}) 的一页并进本地索引（纯逻辑，单元测试直接测）。先处理删除再处理新增和修改：同一张收据的删除
// 记录序号总比它现在这条小，所以同一页里先删后加才对。moved 的删除只是挪了月份，这张还在，不动缓存。
// Merge one page of the host's list({since}) into the local index (pure logic, unit tested). Removals go before
// additions and edits: a receipt's removal records always carry a smaller seq than its current entry, so within a page
// removing first is right. A moved removal only changed months; the receipt remains and its cache stays.
object SyncLogic {
    class Result(
        /** 真删掉的（缓存要清）。/ Really removed (clear their cache). */
        val gone: List<String>,
        /** 新收藏的（要下载）。/ Newly favorited (to download). */
        val newFavs: List<String>,
        /** 取消收藏的（回普通缓存）。/ Unfavorited (back to the normal cache). */
        val unFavs: List<String>,
        val reset: Boolean,
    )

    fun apply(index: MutableMap<String, JSONObject>, page: JSONObject): Result {
        val reset = page.optBoolean("reset")
        val wasFav = index.filterValues { it.optBoolean("fav") }.keys.toMutableSet()
        if (reset) index.clear()
        val gone = mutableListOf<String>()
        page.optJSONArray("removed")?.let { arr ->
            for (i in 0 until arr.length()) {
                val r = arr.getJSONObject(i)
                if (r.optBoolean("moved")) continue
                val id = r.getString("id")
                index.remove(id)
                gone.add(id)
            }
        }
        val newFavs = mutableListOf<String>()
        val unFavs = mutableListOf<String>()
        page.optJSONArray("items")?.let { arr ->
            for (i in 0 until arr.length()) {
                val it = arr.getJSONObject(i)
                val id = it.getString("id")
                index[id] = it
                val fav = it.optBoolean("fav")
                if (fav && id !in wasFav) newFavs.add(id)
                if (!fav && id in wasFav) unFavs.add(id)
            }
        }
        if (reset) for (id in wasFav) if (index[id]?.optBoolean("fav") != true && id !in unFavs) unFavs.add(id)
        return Result(gone, newFavs, unFavs, reset)
    }

    /** 普通缓存超了要删哪些：按上次看的时间从旧到新，收藏的不删。/ Which to drop when the normal cache is over the
     *  limit: oldest viewed first, favorites never. meta 是 id → (上次看的毫秒, 字节)。/ meta maps id to (last viewed ms,
     *  bytes). */
    fun evict(meta: Map<String, Pair<Long, Long>>, favs: Set<String>, limit: Long): List<String> {
        var total = meta.filterKeys { it !in favs }.values.sumOf { it.second }
        if (total <= limit) return emptyList()
        val out = mutableListOf<String>()
        for ((id, v) in meta.entries.filter { it.key !in favs }.sortedBy { it.value.first }) {
            if (total <= limit) break
            total -= v.second
            out.add(id)
        }
        return out
    }
}
