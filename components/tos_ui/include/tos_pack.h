/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：打包缓存（照 Treader 的缓存包）：很多小东西（列表缩略图这类）按 key 追加写进两个大段文件，不在 TF 卡上一张一个
 * 小文件地建删。路径写成 "<目录>/<名字>.pack#<key>"，段文件是 "<名字>.pack.0" 和 ".1"；PSRAM 里只放索引。一段写满
 * （默认 3 MB，可以按缓存另定）就清空另一段接着写，里面的旧东西一起作废，所以卡上永远只有两个文件、不会越用越大。掉电写了半条的记录扫描时
 * 当作没有。
 *
 * English: Pack cache (after Treader's cache pack): many small things (list thumbnails and the like) are appended by
 * key into two large segment files instead of creating and deleting one small file each on the TF card. Paths are
 * written "<dir>/<name>.pack#<key>"; the segments are "<name>.pack.0" and ".1"; only the index lives in PSRAM. When one
 * segment is full (3 MB unless set per cache) the other is emptied and written next, dropping what it held, so the card only ever holds two
 * files that never grow without bound. A record half-written at power loss is treated as absent when scanning.
 *
 * 冻结：只写 TF 卡；一个缓存只有两个段文件，不另建小文件。
 * Frozen: writes the TF card only; a cache is exactly two segment files, never extra small files.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// path 是不是打包缓存里的一条（含 ".pack#"）；是就拆成段文件前缀和 key。/ Whether path is an entry in a pack cache
/// (contains ".pack#"); if so, split it into the segment prefix and the key.
bool tos_pack_split(const char* path, char* base, size_t base_cap, char* key, size_t key_cap);
/// 存一条（同 key 的旧的作废）；len 为 0 是删掉。/ Store an entry (an older one with the key is dropped); len 0 deletes.
bool tos_pack_put(const char* path, const uint8_t* data, size_t len);
/// 这条有没有；有就给出大小。/ Whether the entry exists; its size when it does.
bool tos_pack_stat(const char* path, size_t* len);
/// 读出一条（PSRAM，调用方 heap_caps_free）；没有返回 NULL。/ Read an entry (PSRAM, freed by the caller with
/// heap_caps_free); NULL when absent.
uint8_t* tos_pack_read(const char* path, size_t* len);
/// 给一个缓存另定段大小（base 是不带 # 的段文件前缀，开机后、第一次用之前调；没定的是 3 MB）。卡上最多占两段。
/// / Give one cache its own segment size (base is the segment prefix without #, set after boot before first use;
/// others are 3 MB). The card holds at most two segments.
void tos_pack_segment_size(const char* base, uint32_t bytes);
/// 这条在较旧的那段里（下次换段会作废）：还要用的话调用方可以再存一遍挪到新段。/ The entry sits in the older segment
/// (dropped at the next switch): a caller still using it may store it again to move it to the current one.
bool tos_pack_old(const char* path);
/// 卡上的文件被删了（应用删文件、卸载）：每个缓存下次用时马上重新看段还在不在，不等一秒。/ Files on the card were
/// deleted (an app removed files, an uninstall): every cache checks its segment again on next use instead of waiting
/// out the second.
void tos_pack_recheck(void);

#ifdef __cplusplus
}
#endif
