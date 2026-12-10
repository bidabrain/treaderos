# 内存预算：只有头文件（include/tos_mem.h）。板子在 board.cmake 里 set(BOARD_MEM_<项> <值>) 就覆盖那一项。
# The memory budget: a header only (include/tos_mem.h). A board overrides an item with set(BOARD_MEM_<item> <value>)
# in board.cmake.
idf_component_register(INCLUDE_DIRS "include" REQUIRES heap log)
foreach(item GLYPH_CACHE_KB ICON_TILES THUMBS SYSTEM_RESERVE_KB APP_AREA_KB)
    if(DEFINED BOARD_MEM_${item})
        target_compile_definitions(${COMPONENT_LIB} INTERFACE BOARD_MEM_${item}=${BOARD_MEM_${item}})
    endif()
endforeach()
