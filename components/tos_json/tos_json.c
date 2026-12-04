/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：极小的 JSON 读取，见 tos_json.h。/ English: Tiny JSON reading; see tos_json.h.
 */
#include "tos_json.h"

#include <ctype.h>
#include <string.h>

static const char* ws(const char* p) {
    while (*p && isspace((unsigned char)*p)) p++;
    return p;
}

const char* tos_json_read_str(const char* p, char* out, size_t cap) {
    size_t n = 0;
    if (!p || *p != '"') return NULL;
    for (p++; *p && *p != '"'; p++) {
        char c = *p;
        if (c == '\\') {
            p++;
            if (!*p) return NULL;
            if (*p == 'u') {
                unsigned cp = 0;
                for (int i = 0; i < 4; i++) {
                    p++;
                    if (!isxdigit((unsigned char)*p)) return NULL;
                    cp = cp * 16 + (isdigit((unsigned char)*p) ? *p - '0' : (tolower((unsigned char)*p) - 'a' + 10));
                }
                char u[3];
                int k = 0;
                if (cp < 0x80) {
                    u[k++] = (char)cp;
                } else if (cp < 0x800) {
                    u[k++] = (char)(0xC0 | cp >> 6);
                    u[k++] = (char)(0x80 | (cp & 0x3F));
                } else {
                    u[k++] = (char)(0xE0 | cp >> 12);
                    u[k++] = (char)(0x80 | ((cp >> 6) & 0x3F));
                    u[k++] = (char)(0x80 | (cp & 0x3F));
                }
                for (int i = 0; i < k && n + 1 < cap; i++) out[n++] = u[i];
                continue;
            }
            c = *p == 'n' ? '\n' : *p == 't' ? '\t' : *p == 'r' ? '\r' : *p == 'b' ? '\b' : *p == 'f' ? '\f' : *p;
        }
        if (n + 1 < cap) out[n++] = c;
    }
    if (cap) out[n] = 0;
    return *p == '"' ? p + 1 : NULL;
}

const char* tos_json_skip(const char* p) {
    p = ws(p);
    if (*p == '"') return tos_json_read_str(p, NULL, 0);
    if (*p == '{' || *p == '[') {
        int depth = 0;
        for (; *p; p++) {
            if (*p == '"') {
                p = tos_json_read_str(p, NULL, 0);
                if (!p) return NULL;
                p--;
            } else if (*p == '{' || *p == '[') {
                depth++;
            } else if (*p == '}' || *p == ']') {
                if (--depth == 0) return p + 1;
            }
        }
        return NULL;
    }
    while (*p && *p != ',' && *p != '}' && *p != ']') p++;
    return p;
}

const char* tos_json_find(const char* obj, const char* key) {
    if (!obj) return NULL;
    const char* p = ws(obj);
    if (*p != '{') return NULL;
    p++;
    for (;;) {
        p = ws(p);
        if (*p == '}' || !*p) return NULL;
        char k[64];
        p = tos_json_read_str(p, k, sizeof(k));
        if (!p) return NULL;
        p = ws(p);
        if (*p != ':') return NULL;
        p = ws(p + 1);
        if (!strcmp(k, key)) return p;
        p = tos_json_skip(p);
        if (!p) return NULL;
        p = ws(p);
        if (*p == ',') p++;
    }
}

bool tos_json_get_str(const char* obj, const char* key, char* out, size_t cap) {
    const char* v = tos_json_find(obj, key);
    return v && *v == '"' && tos_json_read_str(v, out, cap);
}

static const char* valid_ws(const char* p) {
    while (*p==' ' || *p=='\t' || *p=='\r' || *p=='\n') p++;
    return p;
}
static const char* valid_string(const char* p) {
    if (*p++!='"') return NULL;
    while (*p && *p!='"') {
        if ((unsigned char)*p<0x20) return NULL;
        if (*p++=='\\') {
            if (!*p) return NULL;
            if (*p=='u') {
                p++;
                for (int i=0;i<4;i++) { if (!isxdigit((unsigned char)*p)) return NULL; p++; }
            } else {
                if (!strchr("\"\\/bfnrt",*p)) return NULL;
                p++;
            }
        }
    }
    return *p=='"' ? p+1 : NULL;
}
static const char* valid_value(const char* p,unsigned depth) {
    p=valid_ws(p);
    if (depth>16 || !*p) return NULL;
    if (*p=='"') return valid_string(p);
    if (*p=='{' || *p=='[') {
        const bool object=*p=='{';
        const char close=object?'}':']';
        p=valid_ws(p+1);
        if (*p==close) return p+1;
        for (;;) {
            if (object) {
                p=valid_string(p);
                if (!p) return NULL;
                p=valid_ws(p);
                if (*p++!=':') return NULL;
            }
            p=valid_value(p,depth+1);
            if (!p) return NULL;
            p=valid_ws(p);
            if (*p==close) return p+1;
            if (*p++!=',') return NULL;
            p=valid_ws(p);
        }
    }
    if (!strncmp(p,"true",4)) return p+4;
    if (!strncmp(p,"false",5)) return p+5;
    if (!strncmp(p,"null",4)) return p+4;
    if (*p=='-') p++;
    if (*p=='0') p++;
    else {
        if (*p<'1' || *p>'9') return NULL;
        while (*p>='0' && *p<='9') p++;
    }
    if (*p=='.') {
        p++;
        if (*p<'0' || *p>'9') return NULL;
        while (*p>='0' && *p<='9') p++;
    }
    if (*p=='e' || *p=='E') {
        p++;
        if (*p=='+' || *p=='-') p++;
        if (*p<'0' || *p>'9') return NULL;
        while (*p>='0' && *p<='9') p++;
    }
    return p;
}
bool tos_json_valid(const char* json) {
    if (!json) return false;
    const char* end=valid_value(json,0);
    return end && !*valid_ws(end);
}
