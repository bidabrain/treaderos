/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：见 tos_cell_proto.h。帧头校验：前三个字节相加得 S，校验 = (S >> 8) ^ S ^ 0x03 的低 8 位。收帧时帧头不对就往后挪
 * 一个字节重新找，不整段丢。
 *
 * English: See tos_cell_proto.h. Header checksum: S is the sum of the first three bytes; the checksum is the low 8 bits
 * of (S >> 8) ^ S ^ 0x03. When a header does not check out, the receiver moves on by one byte and looks again rather
 * than dropping the whole chunk.
 */
#include "tos_cell_proto.h"

#include <stdlib.h>
#include <string.h>

const uint8_t CELL_HANDSHAKE_REQ[12] = {'S', 'P', 'I', 'C', 0x02, 0x04, 0x0C, 0, 0, 0, 0, 0};
const uint8_t CELL_HANDSHAKE_ACK[6] = {'S', 'P', 'I', 'C', 0x01, 0x80};

static uint8_t hdr_sum(const uint8_t* h) {
    const unsigned s = (unsigned)h[0] + h[1] + h[2];
    return (uint8_t)(((s >> 8) ^ s ^ 0x03) & 0xFF);
}

int cell_hdr_make(uint8_t hdr[CELL_HDR], int type, int seq, size_t len) {
    hdr[0] = (uint8_t)(len & 0xFF);
    hdr[1] = (uint8_t)(((seq & 0x0F) << 4) | ((len >> 8) & 0x0F));
    hdr[2] = (uint8_t)((type & 0x03) << 2);
    hdr[3] = hdr_sum(hdr);
    return CELL_HDR;
}

bool cell_hdr_parse(const uint8_t hdr[CELL_HDR], int* type, size_t* len) {
    if (hdr_sum(hdr) != hdr[3]) return false;
    *len = (size_t)hdr[0] | ((size_t)(hdr[1] & 0x0F) << 8);
    *type = (hdr[2] >> 2) & 0x03;
    return CELL_HDR + *len <= CELL_FRAME_MAX;
}

void cell_rx_reset(cell_rx_t* rx) {
    rx->have = rx->want = 0;
}

void cell_rx_feed(cell_rx_t* rx, const uint8_t* data, size_t n, cell_frame_cb cb, void* arg) {
    while (n) {
        if (!rx->want) {
            // 凑帧头。/ Gather the header.
            const size_t take = CELL_HDR - rx->have < n ? CELL_HDR - rx->have : n;
            memcpy(rx->buf + rx->have, data, take);
            rx->have += take;
            data += take;
            n -= take;
            if (rx->have < CELL_HDR) return;
            int type;
            size_t len;
            if (!cell_hdr_parse(rx->buf, &type, &len)) {
                // 不对：丢一个字节，剩下三个当新帧头的开头。/ Bad: drop one byte, the other three start a new header.
                memmove(rx->buf, rx->buf + 1, CELL_HDR - 1);
                rx->have = CELL_HDR - 1;
                rx->bad++;
                continue;
            }
            rx->want = CELL_HDR + len;
        }
        const size_t take = rx->want - rx->have < n ? rx->want - rx->have : n;
        memcpy(rx->buf + rx->have, data, take);
        rx->have += take;
        data += take;
        n -= take;
        if (rx->have == rx->want) {
            int type = -1;
            size_t len = 0;
            cell_hdr_parse(rx->buf, &type, &len);
            const size_t done = rx->want;
            rx->have = rx->want = 0;
            if (type == CELL_T_ETH || type == CELL_T_AT) cb(arg, type, rx->buf + CELL_HDR, done - CELL_HDR);
        }
    }
}

// 有没有正好是 line 的一整行（前后是行首行尾）。/ Whether there is a whole line that is exactly line.
static bool has_line(const char* text, const char* line) {
    const size_t n = strlen(line);
    for (const char* p = strstr(text, line); p; p = strstr(p + 1, line)) {
        const bool start = p == text || p[-1] == '\n' || p[-1] == '\r';
        const bool end = p[n] == '\r' || p[n] == '\n';
        if (start && end) return true;
    }
    return false;
}

// 有没有以 prefix 开头的一整行。/ Whether some complete line starts with prefix.
static bool has_line_prefix(const char* text, const char* prefix) {
    for (const char* p = strstr(text, prefix); p; p = strstr(p + 1, prefix)) {
        const bool start = p == text || p[-1] == '\n' || p[-1] == '\r';
        if (start && strpbrk(p, "\r\n")) return true;
    }
    return false;
}

int cell_at_final(const char* text) {
    if (has_line(text, "OK")) return 1;
    if (has_line(text, "ERROR") || has_line_prefix(text, "+CME ERROR") || has_line_prefix(text, "+CMS ERROR")) return -1;
    return 0;
}

bool cell_at_field(const char* text, const char* name, char* out, size_t cap) {
    if (!cap) return false;
    out[0] = 0;
    const size_t n = strlen(name);
    for (const char* p = strstr(text, name); p; p = strstr(p + 1, name)) {
        if (!(p == text || p[-1] == '\n' || p[-1] == '\r') || p[n] != ':') continue;
        p += n + 1;
        while (*p == ' ') p++;
        size_t i = 0;
        while (p[i] && p[i] != '\r' && p[i] != '\n' && i + 1 < cap) {
            out[i] = p[i];
            i++;
        }
        out[i] = 0;
        return true;
    }
    return false;
}

// 逗号分开的第 k 项（从 0 数）转成整数；拿不到返回 -1。/ The k-th comma-separated field (from 0) as an integer; -1
// when absent.
static int field_int(const char* s, int k) {
    for (int i = 0; i < k; i++) {
        s = strchr(s, ',');
        if (!s) return -1;
        s++;
    }
    while (*s == ' ' || *s == '"') s++;
    if (*s < '0' || *s > '9') return -1;
    return atoi(s);
}

int cell_cereg_stat(const char* text, bool urc) {
    char v[96];
    if (!cell_at_field(text, "+CEREG", v, sizeof(v))) return -1;
    return field_int(v, urc ? 0 : 1);
}

int cell_csq(const char* text) {
    char v[32];
    if (!cell_at_field(text, "+CSQ", v, sizeof(v))) return -1;
    return field_int(v, 0);
}

bool cell_cops_name(const char* text, char* out, size_t cap) {
    char v[96];
    if (!cap) return false;
    out[0] = 0;
    if (!cell_at_field(text, "+COPS", v, sizeof(v))) return false;
    const char* q = strchr(v, '"');
    if (!q) return false;
    const char* e = strchr(q + 1, '"');
    if (!e) return false;
    size_t n = (size_t)(e - q - 1);
    if (n >= cap) n = cap - 1;
    memcpy(out, q + 1, n);
    out[n] = 0;
    return n > 0;
}

int cell_netdev_state(const char* text) {
    char v[64];
    if (!cell_at_field(text, "+ECNETDEVCTL", v, sizeof(v))) return 0;
    const int st = field_int(v, 3);
    return st < 0 ? 0 : st;
}

int cell_sim_slot(const char* text) {
    const char* p = strstr(text, "\"SimSlot\"");
    if (!p) return -1;
    p = strchr(p, ',');
    if (!p) return -1;
    p++;
    while (*p == ' ') p++;
    return *p >= '0' && *p <= '9' ? *p - '0' : -1;
}
