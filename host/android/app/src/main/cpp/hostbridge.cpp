// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 在当前线程里跑 Node（一个进程只能跑一次，返回时 Node 已经退出）：先设环境变量，把 stdout / stderr 接到日志文件，参数按
// nodejs-mobile 的要求放在一整块内存里。
// Runs Node on the calling thread (once per process; returning means Node exited): sets the environment, sends stdout
// / stderr to the log file and lays the arguments out in one block as nodejs-mobile requires.

#include <fcntl.h>
#include <jni.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <string>
#include <vector>

#include "node.h"

static std::vector<std::string> strings(JNIEnv* env, jobjectArray arr) {
    std::vector<std::string> out;
    const jsize n = env->GetArrayLength(arr);
    for (jsize i = 0; i < n; i++) {
        auto s = (jstring)env->GetObjectArrayElement(arr, i);
        const char* c = env->GetStringUTFChars(s, nullptr);
        out.emplace_back(c);
        env->ReleaseStringUTFChars(s, c);
        env->DeleteLocalRef(s);
    }
    return out;
}

extern "C" JNIEXPORT jint JNICALL Java_com_treaderos_host_NodeBridge_run(JNIEnv* env, jclass, jobjectArray jargs,
                                                                         jobjectArray jvars, jstring jlog) {
    for (const auto& kv : strings(env, jvars)) {
        const size_t eq = kv.find('=');
        if (eq != std::string::npos) setenv(kv.substr(0, eq).c_str(), kv.substr(eq + 1).c_str(), 1);
    }

    const char* log = env->GetStringUTFChars(jlog, nullptr);
    const int fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    env->ReleaseStringUTFChars(jlog, log);
    if (fd >= 0) {
        dup2(fd, STDOUT_FILENO);
        dup2(fd, STDERR_FILENO);
        close(fd);
        setvbuf(stdout, nullptr, _IONBF, 0);
        setvbuf(stderr, nullptr, _IONBF, 0);
    }

    const auto args = strings(env, jargs);
    size_t total = 0;
    for (const auto& a : args) total += a.size() + 1;
    // 进程退出前一直要用，不释放。/ Needed until the process exits; never freed.
    char* block = (char*)calloc(total, 1);
    std::vector<char*> argv;
    char* p = block;
    for (const auto& a : args) {
        memcpy(p, a.c_str(), a.size());
        argv.push_back(p);
        p += a.size() + 1;
    }
    return node::Start((int)argv.size(), argv.data());
}
