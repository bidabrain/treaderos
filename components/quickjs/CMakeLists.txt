# QuickJS-ng 原样编译，不带 libc 扩展（文件、进程、网络）。/ QuickJS-ng built as is, without the libc extras (files,
# processes, networking).
idf_component_register(
    SRCS "quickjs-amalgam.c"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES pthread
)
# 第三方代码：关掉会把警告当错误的选项。/ Third-party code: turn off warnings-as-errors.
target_compile_options(${COMPONENT_LIB} PRIVATE -w -O2)
# QuickJS 有几处把 uint32_t / int32_t 变量按 int 指针传（如字符串迭代器 string_getc(p, (int *)&idx)）。ESP-IDF 的
# xtensa 工具链里 uint32_t 是 unsigned long、int32_t 是 long，和 int 不算同类，按严格别名规则 GCC 15 认定被调函数写的
# int 改不了 idx，把写回删掉：for...of 遍历字符串永远停在第一个字，直到 2 秒时限。电脑上 uint32_t 是 unsigned int，
# 不出问题。关掉严格别名，这类写法都按原意编译。
# QuickJS passes uint32_t / int32_t variables as int pointers in a few places (e.g. the string iterator's
# string_getc(p, (int *)&idx)). In ESP-IDF's xtensa toolchain uint32_t is unsigned long and int32_t is long, not
# compatible with int, so under strict aliasing GCC 15 decides the callee's int store cannot change idx and drops the
# write-back: for...of over a string returns its first character forever until the 2 s limit. On a PC uint32_t is
# unsigned int and nothing breaks. Without strict aliasing every such cast compiles as written.
target_compile_options(${COMPONENT_LIB} PRIVATE -fno-strict-aliasing)
