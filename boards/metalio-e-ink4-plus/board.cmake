# Metalio E-Ink4-Plus：ESP32-S31。用到的驱动由 components/board/CMakeLists.txt 的 PRIV_REQUIRES 列出。
# Metalio E-Ink4-Plus: ESP32-S31. The drivers it uses are listed in PRIV_REQUIRES of components/board/CMakeLists.txt.
set(BOARD_TARGET esp32s31)
set(BOARD_DISPLAY_NAME "Metalio E-Ink4-Plus")
set(BOARD_RELEASED 1)
# 蓝牙：芯片有经典蓝牙和 BLE；先用和小纸 Pico 同一套 BLE（NimBLE），经典蓝牙等实机核对后再改成 dual。/ Bluetooth:
# the chip has Classic and BLE; it uses the same BLE stack (NimBLE) as Read Pico for now and becomes dual once Classic
# is checked on the device.
set(BOARD_BT ble)
