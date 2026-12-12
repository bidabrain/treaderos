/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：编固件时在电脑上跑的小工具：用固件里同一份 QuickJS 把内置桌面的源码编成字节码，嵌进固件，设备开机直接从
 * flash 载入。用法：qjs_bytecode <源码> <输出> <文件名（报错和调用栈里显示的名字，要和设备上一样）>。
 * QuickJS 的字节码格式和字长无关（BigInt 固定按 32 位分段），64 位电脑编的 32 位设备能读。
 *
 * English: A build-time host tool: compiles the built-in launcher's source to bytecode with the firmware's own
 * QuickJS, embedded in the firmware so the device loads it straight from flash at boot. Usage: qjs_bytecode
 * <source> <output> <file name (shown in errors and stacks; must match the device)>. QuickJS bytecode does not depend
 * on the word size (BigInt limbs are fixed at 32 bits), so what a 64-bit computer writes a 32-bit device reads.
 *
 * 冻结：只编译，不运行源码。/ Frozen: compiles only, never runs the source.
 */
#include <stdio.h>
#include <stdlib.h>

#include "quickjs.h"

static char* slurp(const char* path, size_t* len) {
    FILE* f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    const long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char* buf = n >= 0 ? malloc((size_t)n + 1) : NULL;
    if (buf && fread(buf, 1, (size_t)n, f) != (size_t)n) {
        free(buf);
        buf = NULL;
    }
    fclose(f);
    if (buf) {
        buf[n] = 0;
        *len = (size_t)n;
    }
    return buf;
}

int main(int argc, char** argv) {
    if (argc != 4) {
        fprintf(stderr, "usage: %s <source.js> <output.bc> <file name>\n", argv[0]);
        return 2;
    }
    size_t len = 0;
    char* src = slurp(argv[1], &len);
    if (!src) {
        fprintf(stderr, "qjs_bytecode: cannot read %s\n", argv[1]);
        return 1;
    }
    JSRuntime* rt = JS_NewRuntime();
    JSContext* ctx = rt ? JS_NewContext(rt) : NULL;
    if (!ctx) return 1;
    JSValue fn = JS_Eval(ctx, src, len, argv[3], JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(fn)) {
        JSValue e = JS_GetException(ctx);
        const char* msg = JS_ToCString(ctx, e);
        fprintf(stderr, "qjs_bytecode: %s: %s\n", argv[1], msg ? msg : "compile error");
        return 1;
    }
    size_t n = 0;
    uint8_t* bc = JS_WriteObject(ctx, &n, fn, JS_WRITE_OBJ_BYTECODE);
    FILE* out = bc ? fopen(argv[2], "wb") : NULL;
    if (!out || fwrite(bc, 1, n, out) != n || fclose(out) != 0) {
        fprintf(stderr, "qjs_bytecode: cannot write %s\n", argv[2]);
        return 1;
    }
    printf("qjs_bytecode: %s -> %s (%zu bytes)\n", argv[1], argv[2], n);
    js_free(ctx, bc);
    JS_FreeValue(ctx, fn);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    free(src);
    return 0;
}
