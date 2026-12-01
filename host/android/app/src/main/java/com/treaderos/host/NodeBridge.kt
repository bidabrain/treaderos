// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

// nodejs-mobile 的入口。一个进程只能跑一次 Node，所以它只在宿主服务自己的进程（:host）里用。
// The nodejs-mobile entry. Node runs once per process, so it is only used in the host service's own process (:host).
object NodeBridge {
    init {
        System.loadLibrary("node")
        System.loadLibrary("hostbridge")
    }

    /// 在当前线程跑 Node，返回退出码。/ Runs Node on the calling thread and returns its exit code.
    @JvmStatic
    external fun run(args: Array<String>, env: Array<String>, logPath: String): Int
}
