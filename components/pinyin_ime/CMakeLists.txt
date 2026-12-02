# 词库编进固件，放在 flash 里直接读（符号 _binary_pinyin_v1_bin_start）。/ The lexicon is built into the firmware
# and read in place from flash (symbol _binary_pinyin_v1_bin_start).
idf_component_register(
    SRCS "pinyin_ime.c"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES heap
    EMBED_FILES "../../sdcard/ime/pinyin-v1.bin"
)
target_compile_definitions(${COMPONENT_LIB} PRIVATE PINYIN_IME_BUILTIN=1)

# 静态分析构建：idf.py -B build-analyze -DTREADER_ANALYZE=1 build
# Static-analysis build: idf.py -B build-analyze -DTREADER_ANALYZE=1 build
if(TREADER_ANALYZE)
    target_compile_options(${COMPONENT_LIB} PRIVATE -fanalyzer -fstack-usage -Wno-error)
endif()
