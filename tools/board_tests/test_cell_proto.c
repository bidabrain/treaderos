// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 4G 模块串口协议：帧头和校验（拿规格里的例子对）、收帧（拆开、粘在一起、前面有垃圾、帧头坏了）、AT 回复解析。
// The 4G module's UART protocol: header and checksum (against the worked examples), frame reception (split, glued,
// junk in front, a broken header) and AT reply parsing.
#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "../../components/tos_cell/tos_cell_proto.c"

typedef struct {
    int n;
    int type[8];
    size_t len[8];
    uint8_t data[8][CELL_FRAME_MAX];
} got_t;

static void on_frame(void* arg, int type, const uint8_t* p, size_t len) {
    got_t* g = arg;
    assert(g->n < 8);
    g->type[g->n] = type;
    g->len[g->n] = len;
    memcpy(g->data[g->n], p, len);
    g->n++;
}

static size_t frame(uint8_t* out, int type, int seq, const void* payload, size_t len) {
    cell_hdr_make(out, type, seq, len);
    memcpy(out + CELL_HDR, payload, len);
    return CELL_HDR + len;
}

static void headers(void) {
    uint8_t h[4];
    cell_hdr_make(h, CELL_T_AT, 0, 3);
    assert(h[0] == 0x03 && h[1] == 0x00 && h[2] == 0x04 && h[3] == 0x04);
    cell_hdr_make(h, CELL_T_ETH, 15, 1514);
    assert(h[0] == 0xEA && h[1] == 0xF5 && h[2] == 0x00 && h[3] == 0xDD);
    int type;
    size_t len;
    assert(cell_hdr_parse(h, &type, &len) && type == CELL_T_ETH && len == 1514);
    h[3] ^= 1;
    assert(!cell_hdr_parse(h, &type, &len));
    cell_hdr_make(h, CELL_T_ETH, 0, CELL_PAYLOAD_MAX + 1);
    assert(!cell_hdr_parse(h, &type, &len));
}

static void receiving(void) {
    static uint8_t wire[4096];
    static uint8_t eth[1500];
    for (size_t i = 0; i < sizeof(eth); i++) eth[i] = (uint8_t)(i * 7);
    size_t n = 0;
    wire[n++] = 0x55;   // 前面的垃圾 / Junk in front
    wire[n++] = 0xAA;
    n += frame(wire + n, CELL_T_AT, 1, "\r\nOK\r\n", 6);
    n += frame(wire + n, CELL_T_ETH, 2, eth, sizeof(eth));
    const size_t bad = n;
    n += frame(wire + n, CELL_T_AT, 3, "XX", 2);
    wire[bad + 3] ^= 0xFF;   // 第三帧的帧头坏了 / The third frame's header is broken
    n += frame(wire + n, CELL_T_AT, 4, "\r\n+CSQ: 18,99\r\n\r\nOK\r\n", 21);

    // 一次全给，和一个字节一个字节给，结果一样。/ All at once and byte by byte give the same result.
    for (int mode = 0; mode < 2; mode++) {
        static got_t g;
        memset(&g, 0, sizeof(g));
        static cell_rx_t rx;
        cell_rx_reset(&rx);
        if (mode == 0) cell_rx_feed(&rx, wire, n, on_frame, &g);
        else
            for (size_t i = 0; i < n; i++) cell_rx_feed(&rx, wire + i, 1, on_frame, &g);
        assert(g.n == 3);
        assert(g.type[0] == CELL_T_AT && g.len[0] == 6 && !memcmp(g.data[0], "\r\nOK\r\n", 6));
        assert(g.type[1] == CELL_T_ETH && g.len[1] == sizeof(eth) && !memcmp(g.data[1], eth, sizeof(eth)));
        assert(g.type[2] == CELL_T_AT && g.len[2] == 21);
        assert(rx.bad > 0);
    }
}

static void replies(void) {
    assert(cell_at_final("\r\nOK\r\n") == 1);
    assert(cell_at_final("\r\n+CGSN: \"861234567890123\"\r\n\r\nOK\r\n") == 1);
    assert(cell_at_final("\r\nERROR\r\n") == -1);
    assert(cell_at_final("\r\n+CME ERROR: 10\r\n") == -1);
    assert(cell_at_final("\r\nO") == 0);
    assert(cell_at_final("\r\nOK") == 0);   // 行还没完 / The line is not finished
    // 运营商名字里的 OK 不算结束。/ An OK inside an operator name is not the end.
    assert(cell_at_final("\r\n+COPS: 0,0,\"OK Mobile\",7\r\n") == 0);

    const char* reg = "\r\n+CEREG: 2,1,\"1A2B\",\"01C2D3E4\",7\r\n\r\nOK\r\n";
    assert(cell_cereg_stat(reg, false) == 1);
    assert(cell_cereg_stat("\r\n+CEREG: 2,3\r\n\r\nOK\r\n", false) == 3);
    assert(cell_cereg_stat("\r\n+CEREG: 5,\"1A2B\",\"01C2D3E4\",7\r\n", true) == 5);
    assert(cell_cereg_stat("\r\nOK\r\n", false) == -1);

    assert(cell_csq("\r\n+CSQ: 18,99\r\n\r\nOK\r\n") == 18);
    assert(cell_csq("\r\n+CSQ: 99,99\r\n\r\nOK\r\n") == 99);
    assert(cell_csq("\r\nOK\r\n") == -1);

    char name[40];
    assert(cell_cops_name("\r\n+COPS: 0,0,\"CHINA MOBILE\",7\r\n\r\nOK\r\n", name, sizeof(name)));
    assert(!strcmp(name, "CHINA MOBILE"));
    assert(!cell_cops_name("\r\n+COPS: 0\r\n\r\nOK\r\n", name, sizeof(name)));

    assert(cell_netdev_state("\r\n+ECNETDEVCTL: 2,1,1,1\r\n\r\nOK\r\n") == 1);
    assert(cell_netdev_state("\r\n+ECNETDEVCTL: 0,0,0,0\r\n\r\nOK\r\n") == 0);
    assert(cell_netdev_state("\r\nOK\r\n") == 0);

    assert(cell_sim_slot("\r\n+ECSIMCFG: \"SimSlot\",1\r\n\r\nOK\r\n") == 1);
    assert(cell_sim_slot("\r\n+ECSIMCFG: \"SimSlot\", 0\r\n\r\nOK\r\n") == 0);
    assert(cell_sim_slot("\r\nOK\r\n") == -1);

    char v[32];
    assert(cell_at_field("\r\n+CSQ: 18,99\r\n", "+CSQ", v, sizeof(v)) && !strcmp(v, "18,99"));
    assert(!cell_at_field("\r\n+CSQX: 1\r\n", "+CSQ", v, sizeof(v)));
}

int main(void) {
    headers();
    receiving();
    replies();
    puts("cell frames, receiver resync and AT parsing passed");
    return 0;
}
