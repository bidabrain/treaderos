# QuickJS-ng 原样编译，不带 libc 扩展（文件、进程、网络）。/ QuickJS-ng built as is, without the libc extras (files,
# processes, networking).
idf_component_register(
    SRCS "quickjs-amalgam.c"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES pthread
)
# 第三方代码：关掉会把警告当错误的选项。/ Third-party code: turn off warnings-as-errors.
target_compile_options(${COMPONENT_LIB} PRIVATE -w -O2)
