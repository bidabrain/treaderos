# Metalio E-Ink4-Plus：ESP32-S31。用到的驱动由 components/board/CMakeLists.txt 的 PRIV_REQUIRES 列出。
# Metalio E-Ink4-Plus: ESP32-S31. The drivers it uses are listed in PRIV_REQUIRES of components/board/CMakeLists.txt.
set(BOARD_TARGET esp32s31)
set(BOARD_DISPLAY_NAME "Metalio E-Ink4-Plus")
set(BOARD_RELEASED 1)
# 蓝牙：芯片有经典蓝牙和 BLE；先用和小纸 Pico 同一套 BLE（NimBLE），经典蓝牙等实机核对后再改成 dual。/ Bluetooth:
# the chip has Classic and BLE; it uses the same BLE stack (NimBLE) as Read Pico for now and becomes dual once Classic
# is checked on the device.
set(BOARD_BT ble)
# 文字抗锯齿的伽马：这块屏上 0.6 把字边缘压得太黑，看着像没有抗锯齿；0.8 保留更多边缘灰（同 kiikoread 在 S31 上实机调出的
# 默认值）。不写就是 0.6（小纸 Pico）。/ Text antialiasing gamma: on this panel 0.6 darkens glyph edges so much that the
# text looks aliased; 0.8 keeps more edge gray (the default kiikoread tuned on an S31 device). Unset means 0.6 (Read Pico).
set(BOARD_TTF_COVER_GAMMA 0.8f)
# 高压轨空闲多久断电（毫秒）：用户反馈画面静置后发灰发黑；官方固件和 FreeInk 每次刷完就断，这里也是 0（刷完马上断）。
# 不写就是 8000（小纸 Pico，和小纸官方固件一样）。/ How long the rails stay up when idle (ms): users saw still images
# drift gray; the stock firmware and FreeInk power down after every update, so 0 here too (off right after). Unset
# means 8000 (Read Pico, as its vendor firmware).
set(BOARD_RAILS_IDLE_MS 0)
# 差分刷连续多少次后升一次整屏 GC16：Metalio 官方固件是 15。不写就是 14（小纸，和小纸官方固件一样）。/ Soft updates
# before one is promoted to a full GC16: 15 in the Metalio vendor firmware. Unset means 14 (Read Pico, as its vendor
# firmware).
set(BOARD_GC16_EVERY 15)
