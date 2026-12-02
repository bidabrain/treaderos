# 板级接口：只有头文件，实现在 boards/<板型>/components/board/。/ The board interface: a header only; the
# implementation is in boards/<board>/components/board/.
idf_component_register(
    INCLUDE_DIRS "include"
    REQUIRES epdiy
)
