/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：传文件规则的实现，见 transfer_rules.h。/ English: Transfer rules; see transfer_rules.h.
 */
#include "transfer_rules.h"

#include <ctype.h>
#include <string.h>

bool transfer_ext_ok(const char* ext) {
    const size_t n = ext ? strlen(ext) : 0;
    if (n < 2 || n > 6 || ext[0] != '.') return false;
    for (size_t i = 1; i < n; i++)
        if (!((ext[i] >= 'a' && ext[i] <= 'z') || (ext[i] >= '0' && ext[i] <= '9'))) return false;
    return true;
}

static int hex(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    c = tolower(c);
    return c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}

bool transfer_url_decode(const char* in, char* out, size_t cap) {
    size_t n = 0;
    for (const char* p = in; *p; p++) {
        if (n + 1 >= cap) return false;
        if (*p == '%' && hex(p[1]) >= 0 && hex(p[2]) >= 0) {
            out[n++] = (char)(hex(p[1]) * 16 + hex(p[2]));
            p += 2;
        } else {
            out[n++] = *p == '+' ? ' ' : *p;
        }
    }
    out[n] = 0;
    return true;
}

bool transfer_name_ok(const char* name, const char* exts) {
    const size_t len = name ? strlen(name) : 0;
    if (!len || len > 120 || name[0] == '.') return false;
    for (const unsigned char* p = (const unsigned char*)name; *p; p++)
        if (*p < 0x20 || *p == 0x7F || *p == '/' || *p == '\\' || *p == ':') return false;
    const char* dot = strrchr(name, '.');
    if (!dot || dot == name || strlen(dot) > 6) return false;
    char ext[8];
    size_t i = 0;
    for (; dot[i] && i < sizeof(ext) - 1; i++) ext[i] = (char)tolower((unsigned char)dot[i]);
    ext[i] = 0;
    // 在空格分开的列表里找完整的一项。/ Look for a whole entry in the space-separated list.
    for (const char* e = exts; e && *e;) {
        const char* sp = strchr(e, ' ');
        const size_t el = sp ? (size_t)(sp - e) : strlen(e);
        if (el == strlen(ext) && !strncmp(e, ext, el)) return true;
        e = sp ? sp + 1 : NULL;
    }
    return false;
}
