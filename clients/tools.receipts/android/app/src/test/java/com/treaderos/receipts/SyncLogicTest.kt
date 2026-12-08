// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncLogicTest {
    private fun item(id: String, at: String, fav: Boolean = false) = JSONObject().put("id", id).put("at", at).put("fav", fav)
    private fun page(items: List<JSONObject> = emptyList(), removed: List<JSONObject> = emptyList(), reset: Boolean = false) =
        JSONObject().put("items", JSONArray(items)).put("removed", JSONArray(removed)).put("reset", reset)

    @Test
    fun addsEditsAndRemoves() {
        val index = linkedMapOf<String, JSONObject>()
        SyncLogic.apply(index, page(listOf(item("a", "2026-11-01T10:00:00"), item("b", "2026-12-01T10:00:00"))))
        assertEquals(setOf("a", "b"), index.keys)
        val r = SyncLogic.apply(index, page(removed = listOf(JSONObject().put("id", "a").put("ym", "2026-11"))))
        assertEquals(listOf("a"), r.gone)
        assertEquals(setOf("b"), index.keys)
    }

    @Test
    fun movedMonthKeepsTheReceiptAndItsCache() {
        val index = linkedMapOf("b" to item("b", "2026-12-01T10:00:00"))
        // 同一页里：先是旧月份的 moved 记录，再是新的那条。/ One page: the moved record for the old month, then the entry.
        val r = SyncLogic.apply(index, page(listOf(item("b", "2026-10-31T23:00:00")), listOf(JSONObject().put("id", "b").put("ym", "2026-12").put("moved", true))))
        assertTrue(r.gone.isEmpty())
        assertEquals("2026-10-31T23:00:00", index["b"]!!.getString("at"))
    }

    @Test
    fun favoritesAreReported() {
        val index = linkedMapOf("a" to item("a", "2026-11-01T10:00:00"), "b" to item("b", "2026-11-02T10:00:00", fav = true))
        val r = SyncLogic.apply(index, page(listOf(item("a", "2026-11-01T10:00:00", fav = true), item("b", "2026-11-02T10:00:00"))))
        assertEquals(listOf("a"), r.newFavs)
        assertEquals(listOf("b"), r.unFavs)
    }

    @Test
    fun resetStartsOver() {
        val index = linkedMapOf("old" to item("old", "2025-01-01T00:00:00", fav = true))
        val r = SyncLogic.apply(index, page(listOf(item("new", "2026-01-01T00:00:00")), reset = true))
        assertTrue(r.reset)
        assertEquals(setOf("new"), index.keys)
        assertEquals(listOf("old"), r.unFavs)
    }

    @Test
    fun evictionSkipsFavoritesAndDropsTheOldestViewed() {
        val meta = mapOf("a" to (1L to 400L), "b" to (2L to 400L), "c" to (3L to 400L), "f" to (0L to 5000L))
        assertEquals(listOf("a", "b"), SyncLogic.evict(meta, setOf("f"), 500))
        assertTrue(SyncLogic.evict(meta, setOf("f"), 1200).isEmpty())
        assertFalse(SyncLogic.evict(meta, emptySet(), 1200).contains("c"))
    }

    @Test
    fun onlyReceiptsPathsAreAllowed() {
        assertTrue(Api.allowed("/v1/apps/tools.receipts/call/list"))
        assertTrue(Api.allowed("/v1/apps/tools.receipts/up/" + "a".repeat(32) + "?name=x.jpg"))
        assertTrue(Api.allowed("/v1/apps/tools.receipts/blob/" + "0".repeat(64)))
        assertTrue(Api.allowed("/v1/pair/start"))
        assertTrue(Api.allowed("/v1/lan/ping"))
        assertFalse(Api.allowed("/v1/apps/xhs.notes/call/list"))
        assertFalse(Api.allowed("/v1/catalog"))
        assertFalse(Api.allowed("/v1/apps/tools.receipts/pkg/abc.tpk"))
        assertFalse(Api.allowed("/v1/apps/tools.receipts/call/../../x"))
        assertFalse(Api.allowed("/panel/api/apps"))
    }

    @Test
    fun hostAddressesAreTidied() {
        assertEquals("https://abc.trycloudflare.com", Api.normalizeHost(" abc.trycloudflare.com/ "))
        assertEquals("http://192.168.1.5:8090", Api.normalizeHost("http://192.168.1.5:8090"))
        assertEquals("", Api.normalizeHost("  "))
    }
}
