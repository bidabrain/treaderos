#pragma once

#include "epd_lcd.h"

#include <stdbool.h>
#include <stdint.h>

typedef bool (*line_cb_func_t)(void*, uint8_t*);
typedef void (*frame_done_func_t)(void*);

void epd_lcd_frame_done_cb(frame_done_func_t, void* payload);
void epd_lcd_line_source_cb(line_cb_func_t, void* payload);
void epd_lcd_start_frame();
/// 帧结束信号迟迟不来时由任务调：停掉 LCD 和 DMA、摘掉回调，不再报帧结束。下一次 start_frame 照常。/ Called from a
/// task when the end-of-frame signal never comes: stop the LCD and DMA and drop the callbacks without reporting the
/// frame done. The next start_frame works as usual.
void epd_lcd_abort_frame(void);
/// 这一帧是不是因为 DMA 错位被中途停掉的（只有 S31 版会检测，S3 版总是 false）。/ Whether this frame was stopped
/// midway because the DMA lost sync (only the S31 driver detects it; the S3 driver always returns false).
bool epd_lcd_scan_failed(void);
