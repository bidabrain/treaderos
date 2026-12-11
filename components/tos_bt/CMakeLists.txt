# 蓝牙系统接口。BOARD_BT（board.cmake，none / ble / dual）决定编进哪套协议栈：ble 时编 NimBLE 的 HID 主机提供者
# （nimble/，来源见 nimble/NOTICE.txt）。外置模块的提供者在板子自己的组件里。/ The Bluetooth system interface.
# BOARD_BT (board.cmake: none / ble / dual) picks the stack: with ble the NimBLE HID host provider (nimble/, sources in
# nimble/NOTICE.txt) is built. External-module providers live in the board's own component.
idf_build_get_property(BOARD_BT TOS_BOARD_BT)
if(NOT BOARD_BT)
    set(BOARD_BT none)
endif()
set(srcs "tos_bt.c")
set(reqs log esp_timer)
if(BOARD_BT STREQUAL "ble")
    list(APPEND srcs "nimble/hid_host.c" "nimble/hid_device.c")
    list(APPEND reqs bt heap tos_mem)
endif()
idf_component_register(
    SRCS ${srcs}
    INCLUDE_DIRS "include"
    PRIV_REQUIRES tos_i18n ${reqs}
)
target_compile_definitions(${COMPONENT_LIB} PRIVATE TOS_BT_KIND="${BOARD_BT}")
