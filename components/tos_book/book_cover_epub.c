/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：从 EPUB 里找封面图（照 Treader main/book/book_cover.c）：EPUB 3 看 manifest 里 properties 含 cover-image 的项，
 * EPUB 2 看 <meta name="cover">，都没有就取文件名带 cover 的图片；交回原始字节，解码和缓存由调用方做。
 *
 * English: Find the cover image inside an EPUB (after Treader's main/book/book_cover.c): EPUB 3's manifest item whose
 * properties include cover-image, EPUB 2's <meta name="cover">, else an image named like "cover"; returns the raw
 * bytes, leaving decoding and caching to the caller.
 *
 * 冻结：只读 EPUB，不写任何文件。/ Frozen: reads the EPUB only and writes nothing.
 */
#include "book_epub.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "esp_heap_caps.h"
#include "zip_reader.h"

#define PSRAM_CAPS (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define PATH_MAX_LEN 320
#define IMAGE_MAX (2u * 1024u * 1024u)
#define OPF_MAX (1024u * 1024u)

static bool has_ext(const char* path, const char* ext) {
    const size_t n = strlen(path), e = strlen(ext);
    return n >= e && !strcasecmp(path + n - e, ext);
}

// 在 [p, end) 的标签里取属性值。/ Read an attribute value inside the tag [p, end).
static bool tag_attr(const char* p, const char* end, const char* name, char* out, size_t cap) {
    const size_t n = strlen(name);
    for (const char* q = p; q + n + 2 < end; q++) {
        if (strncmp(q, name, n) || (q > p && !isspace((unsigned char)q[-1]))) continue;
        const char* v = q + n;
        while (v < end && isspace((unsigned char)*v)) v++;
        if (v >= end || *v != '=') continue;
        v++;
        while (v < end && isspace((unsigned char)*v)) v++;
        if (v >= end || (*v != '"' && *v != '\'')) continue;
        const char quote = *v++;
        const char* e = memchr(v, quote, (size_t)(end - v));
        if (!e || (size_t)(e - v) >= cap) return false;
        memcpy(out, v, (size_t)(e - v));
        out[e - v] = 0;
        return true;
    }
    return false;
}

// 遍历某种标签，回调返回 true 停止。/ Walk tags of one name; stop when the callback returns true.
typedef bool (*tag_fn)(const char* p, const char* end, void* arg, char* out, size_t cap);
static bool each_tag(const char* xml, const char* tag, tag_fn fn, void* arg, char* out, size_t cap) {
    const size_t n = strlen(tag);
    for (const char* p = strstr(xml, tag); p; p = strstr(p + n, tag)) {
        const char c = p[n];
        if (c != ' ' && c != '\t' && c != '\n' && c != '\r' && c != '/' && c != '>') continue;
        const char* end = strchr(p, '>');
        if (!end) return false;
        if (fn(p, end, arg, out, cap)) return true;
    }
    return false;
}

// EPUB 3：manifest 里 properties 含 cover-image 的项。/ EPUB 3: the manifest item whose properties include cover-image.
static bool item_cover_image(const char* p, const char* end, void* arg, char* out, size_t cap) {
    (void)arg;
    char props[96];
    return tag_attr(p, end, "properties", props, sizeof(props)) && strstr(props, "cover-image") &&
           tag_attr(p, end, "href", out, cap);
}

// EPUB 2：<meta name="cover" content="id"/>。/ EPUB 2: <meta name="cover" content="id"/>.
static bool meta_cover(const char* p, const char* end, void* arg, char* out, size_t cap) {
    (void)arg;
    char name[16];
    return tag_attr(p, end, "name", name, sizeof(name)) && !strcmp(name, "cover") && tag_attr(p, end, "content", out, cap);
}

static bool item_by_id(const char* p, const char* end, void* arg, char* out, size_t cap) {
    char id[128];
    return tag_attr(p, end, "id", id, sizeof(id)) && !strcmp(id, (const char*)arg) && tag_attr(p, end, "href", out, cap);
}

// 解开 %XX，处理 ./ 和 ../，拼成 ZIP 内路径。/ Decode %XX, resolve ./ and ../, and join into a ZIP path.
static bool resolve(const char* base_dir, const char* href, char* out, size_t cap) {
    char joined[PATH_MAX_LEN];
    if (snprintf(joined, sizeof(joined), "%s%s", base_dir, href) >= (int)sizeof(joined)) return false;
    char* q = strchr(joined, '#');
    if (q) *q = 0;
    size_t o = 0;
    for (const char* p = joined; *p && o + 1 < cap;) {
        if (p[0] == '%' && isxdigit((unsigned char)p[1]) && isxdigit((unsigned char)p[2])) {
            char hex[3] = {p[1], p[2], 0};
            out[o++] = (char)strtol(hex, NULL, 16);
            p += 3;
        } else {
            out[o++] = *p++;
        }
    }
    out[o] = 0;
    // 逐段处理 . 和 ..。/ Resolve . and .. segment by segment.
    char tmp[PATH_MAX_LEN];
    size_t t = 0;
    char* save = NULL;
    for (char* seg = strtok_r(out, "/", &save); seg; seg = strtok_r(NULL, "/", &save)) {
        if (!strcmp(seg, ".")) continue;
        if (!strcmp(seg, "..")) {
            while (t && tmp[t - 1] != '/') t--;
            if (t) t--;
            continue;
        }
        size_t n = strlen(seg);
        if (t + n + 2 >= sizeof(tmp)) return false;
        if (t) tmp[t++] = '/';
        memcpy(tmp + t, seg, n);
        t += n;
    }
    tmp[t] = 0;
    snprintf(out, cap, "%s", tmp);
    return t > 0;
}

static char* extract(zip_reader_t* zip, int index, size_t max, size_t* len) {
    const size_t n = zip_entry_size(zip, index);
    if (!n || n > max) return NULL;
    char* buf = heap_caps_malloc(n + 1, PSRAM_CAPS);
    if (!buf) return NULL;
    if (zip_extract(zip, index, buf, n) != ESP_OK) { heap_caps_free(buf); return NULL; }
    buf[n] = 0;
    *len = n;
    return buf;
}

// 不区分大小写地查子串。/ Case-insensitive substring search.
static bool contains_nocase(const char* s, const char* needle) {
    const size_t n = strlen(needle);
    for (; *s; s++) if (!strncasecmp(s, needle, n)) return true;
    return false;
}

static bool image_name(const char* name) {
    return has_ext(name, ".jpg") || has_ext(name, ".jpeg") || has_ext(name, ".png");
}

// 读出 EPUB 封面图的原始字节。/ Read the raw bytes of the EPUB cover image.
uint8_t* book_epub_cover_bytes(const char* path, size_t* len) {
    zip_reader_t* zip = NULL;
    if (zip_open(path, &zip) != ESP_OK) return NULL;
    char opf_path[PATH_MAX_LEN] = "", href[PATH_MAX_LEN] = "", target[PATH_MAX_LEN] = "";
    size_t n = 0;
    char* xml = NULL;
    int index = zip_find(zip, "META-INF/container.xml");
    if (index >= 0 && (xml = extract(zip, index, 64 * 1024, &n))) {
        const char* root = strstr(xml, "<rootfile");
        const char* end = root ? strchr(root, '>') : NULL;
        if (end) tag_attr(root, end, "full-path", opf_path, sizeof(opf_path));
        heap_caps_free(xml);
        xml = NULL;
    }
    index = opf_path[0] ? zip_find(zip, opf_path) : -1;
    if (index >= 0 && (xml = extract(zip, index, OPF_MAX, &n))) {
        char id[128];
        bool found = each_tag(xml, "<item", item_cover_image, NULL, href, sizeof(href));
        if (!found && each_tag(xml, "<meta", meta_cover, NULL, id, sizeof(id)))
            found = each_tag(xml, "<item", item_by_id, id, href, sizeof(href));
        if (found && image_name(href)) {
            char dir[PATH_MAX_LEN];
            snprintf(dir, sizeof(dir), "%s", opf_path);
            char* slash = strrchr(dir, '/');
            if (slash) slash[1] = 0;
            else dir[0] = 0;
            resolve(dir, href, target, sizeof(target));
        }
        heap_caps_free(xml);
    }
    index = target[0] ? zip_find(zip, target) : -1;
    // 元数据没写封面时，找文件名带 cover 的图片。/ Without cover metadata, take an image named like "cover".
    for (int i = 0; index < 0 && i < (int)zip_entry_count(zip); i++) {
        const char* name = zip_entry_name(zip, i);
        if (!name || !image_name(name)) continue;
        const char* base = strrchr(name, '/');
        base = base ? base + 1 : name;
        if (contains_nocase(base, "cover")) index = i;
    }
    uint8_t* data = index >= 0 ? (uint8_t*)extract(zip, index, IMAGE_MAX, len) : NULL;
    zip_close(zip);
    return data;
}
