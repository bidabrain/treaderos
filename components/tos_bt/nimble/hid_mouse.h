/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：蓝牙鼠标当翻页器：从 HID 报告映射里找出鼠标的报告号、按键位和滚轮位，再把一份报告折算成翻页（左键下一页、
 * 右键上一页，滚轮往下下一页、往上上一页）；移动不管。纯计算，不碰协议栈，主机测试直接用。
 *
 * English: A Bluetooth mouse as a page turner: find the mouse's report id, button bits and wheel bits in the HID report
 * map, then turn one report into a page turn (left click next, right click previous, wheel down next, wheel up
 * previous); movement is ignored. Pure computation with no stack calls, so host tests use it directly.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/// 鼠标报告的布局。/ The mouse report layout.
typedef struct {
    bool found;          ///< 映射里有鼠标 / The map declares a mouse
    uint8_t rid;         ///< 报告号（0 表示没有） / Report id (0 for none)
    int16_t btn_bit;     ///< 按键起始位 / First button bit
    uint8_t btn_count;   ///< 按键个数（最多 8） / Number of buttons (at most 8)
    int16_t wheel_bit;   ///< 滚轮起始位，-1 没有 / First wheel bit, -1 for none
    uint8_t wheel_size;  ///< 滚轮位数 / Wheel bits
} hid_mouse_t;

/// 折算时要记的：上一份的按键、上次滚轮翻页的时刻。/ What turning reports into pages remembers: the last buttons and
/// when the wheel last turned a page.
typedef struct {
    uint8_t buttons;
    uint32_t wheel_ms;
} hid_mouse_state_t;

// HID 位序：字节内低位在前。/ HID bit order: least significant bit first within each byte.
static inline unsigned hid_mouse_bits(const uint8_t* p, size_t n, int bit, int bits) {
    unsigned v = 0;
    for (int i = 0; i < bits; ++i) {
        const int idx = bit + i;
        const size_t byte = (size_t)(idx / 8);
        if (byte >= n) break;
        v |= ((unsigned)((p[byte] >> (idx % 8)) & 1u)) << i;
    }
    return v;
}

/// 按规范逐项解报告映射（短条目 1、2、4 字节），找鼠标那个应用集合里输入报告的按键位和滚轮位，只记第一个鼠标。
/// Walk the report map item by item per the spec (short items of 1, 2 or 4 bytes) for the button and wheel bits of the
/// input report in the Mouse application collection; only the first mouse is kept.
static inline void hid_mouse_parse(const uint8_t* map, size_t len, hid_mouse_t* m) {
    *m = (hid_mouse_t){.btn_bit = -1, .wheel_bit = -1};
    uint32_t page = 0, size = 0, count = 0, rid = 0, bit = 0;
    uint32_t usages[16];
    int nus = 0, depth = 0, mouse_depth = -1;
    bool done = false;
    for (size_t i = 0; map && i < len && !done;) {
        const uint8_t prefix = map[i];
        if (prefix == 0xFE) break;  // 长条目，鼠标不用 / Long items: not used by mice
        size_t sz = prefix & 3u;
        if (sz == 3) sz = 4;
        if (i + 1 + sz > len) break;
        uint32_t val = 0;
        for (size_t k = 0; k < sz; k++) val |= (uint32_t)map[i + 1 + k] << (8 * k);
        i += 1 + sz;
        switch (prefix & 0xFCu) {
            case 0x04: page = val; break;                         // 用途页 / Usage page
            case 0x08: if (nus < 16) usages[nus++] = val; break;  // 用途 / Usage
            case 0x74: size = val; break;                         // 报告位数 / Report size
            case 0x94: count = val; break;                        // 报告个数 / Report count
            case 0x84: rid = val; bit = 0; break;                 // 报告号：位从头数 / Report id: bits restart
            case 0xA0:                                            // 集合开始 / Collection
                if (mouse_depth < 0 && page == 0x01 && nus && usages[nus - 1] == 0x02) mouse_depth = depth;
                depth++;
                nus = 0;
                break;
            case 0xC0:                                            // 集合结束 / End collection
                if (depth) depth--;
                if (mouse_depth >= 0 && depth <= mouse_depth) {
                    m->found = m->btn_bit >= 0;
                    done = m->found;
                    mouse_depth = -1;
                }
                break;
            case 0x80:                                            // 输入 / Input
                if (mouse_depth >= 0 && !(val & 1u)) {
                    if (page == 0x09 && m->btn_bit < 0) {
                        m->rid = (uint8_t)rid;
                        m->btn_bit = (int16_t)bit;
                        m->btn_count = (uint8_t)(count > 8 ? 8 : count);
                    } else if (page == 0x01) {
                        for (int k = 0; k < nus && k < (int)count; k++)
                            if (usages[k] == 0x38 && m->wheel_bit < 0 && size && size <= 16) {
                                m->wheel_bit = (int16_t)(bit + (uint32_t)k * size);
                                m->wheel_size = (uint8_t)size;
                            }
                    }
                }
                bit += size * count;
                nus = 0;
                break;
            case 0x90: case 0xB0: nus = 0; break;                 // 输出、特性不占输入位 / Output and feature bits
            default: break;
        }
    }
}

/// 一份鼠标报告折算成翻页：+1 下一页、-1 上一页、0 不翻。新按下的左键下一页、右键上一页；滚轮往下下一页、往上上一页，
/// 150 ms 内只算一次；移动不管。/ One mouse report as a page turn: +1 next, -1 previous, 0 none. A fresh left click is
/// next and a right click previous; the wheel down is next and up previous, at most once per 150 ms; movement is
/// ignored.
static inline int hid_mouse_turn(const hid_mouse_t* m, hid_mouse_state_t* st, const uint8_t* p, size_t n,
                                 uint32_t now_ms) {
    if (!m->found) return 0;
    const unsigned buttons = hid_mouse_bits(p, n, m->btn_bit, m->btn_count ? m->btn_count : 3);
    const unsigned fresh = buttons & ~(unsigned)st->buttons;
    st->buttons = (uint8_t)buttons;
    if (fresh & 1u) return 1;
    if (fresh & 2u) return -1;
    if (m->wheel_bit >= 0 && m->wheel_size) {
        unsigned w = hid_mouse_bits(p, n, m->wheel_bit, m->wheel_size);
        if (w & (1u << (m->wheel_size - 1))) w |= ~0u << m->wheel_size;  // 有符号 / Signed
        const int wheel = (int)w;
        if (wheel && now_ms - st->wheel_ms >= 150) {
            st->wheel_ms = now_ms;
            return wheel < 0 ? 1 : -1;
        }
    }
    return 0;
}
