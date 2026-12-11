// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.content.Context
import java.io.File

// 内置的番茄下载器（Tomato-Novel-Downloader 安卓版，MIT）：网页模式，只听本机 127.0.0.1，和 Docker 里一样不设密码，
// 只给宿主的番茄书库应用用。退出了就隔一会儿重开，连着失败就越等越久。
// The bundled Tomato downloader (Tomato-Novel-Downloader's Android build, MIT): web mode on 127.0.0.1 only and, as in
// Docker, without a password, used only by the host's Tomato app. It restarts after exiting, waiting longer after
// repeated failures.
class TomatoProcess(private val c: Context) {
    @Volatile private var proc: Process? = null
    @Volatile private var stopped = false

    fun binary() = File(c.applicationInfo.nativeLibraryDir, "libtomato.so")

    fun start() {
        if (!binary().exists()) {
            HostFiles.tomatoLog(c).writeText("no Tomato downloader for this CPU\n")
            return
        }
        Thread({ loop() }, "tomato").apply { isDaemon = true }.start()
    }

    private fun loop() {
        var wait = 5_000L
        while (!stopped) {
            val begun = System.currentTimeMillis()
            try {
                val dir = HostFiles.tomatoDir(c)
                val books = File(dir, "books").apply { mkdirs() }
                val tmp = File(c.cacheDir, "tomato").apply { mkdirs() }
                privateConfig(File(dir, "config.yml"))
                val pb = ProcessBuilder(binary().absolutePath, "--server", "--data-dir", dir.absolutePath)
                    .directory(books)
                    .redirectErrorStream(true)
                    .redirectOutput(ProcessBuilder.Redirect.appendTo(HostFiles.tomatoLog(c)))
                pb.environment().apply {
                    put("TOMATO_WEB_ADDR", "127.0.0.1:${HostFiles.TOMATO_PORT}")
                    put("HOME", dir.absolutePath)
                    put("TMPDIR", tmp.absolutePath)
                    put("TZ", java.util.TimeZone.getDefault().id)
                }
                trimLog()
                proc = pb.start()
                val code = proc!!.waitFor()
                HostFiles.tomatoLog(c).appendText("\nexited with code $code\n")
            } catch (e: Exception) {
                HostFiles.tomatoLog(c).appendText("\nfailed to start: $e\n")
            }
            if (stopped) break
            // 跑了一阵才退出的算偶然，重新从 5 秒等起。/ An exit after a good run is a one-off: wait 5 s again.
            wait = if (System.currentTimeMillis() - begun > 10 * 60_000L) 5_000L else (wait * 2).coerceAtMost(10 * 60_000L)
            try {
                Thread.sleep(wait)
            } catch (_: InterruptedException) {
                break
            }
        }
    }

    // 新版下载器要求配置文件只有自己能读写（600），老版本写出的 644 会让它起不来（“config permissions do not match
    // the private policy”）。每次启动前收紧一次，内容不动。/ Newer downloaders require the config to be readable and
    // writable by the owner only (600); a 644 file from an older version stops them ("config permissions do not match
    // the private policy"). Tighten it before every start, leaving the content alone.
    private fun privateConfig(f: File) {
        if (!f.exists()) return
        try {
            android.system.Os.chmod(f.absolutePath, "600".toInt(8))
        } catch (e: Exception) {
            HostFiles.tomatoLog(c).appendText("\ncould not chmod config.yml: $e\n")
        }
    }

    // 日志超过 2 MB 就从头记。/ Start the log over past 2 MB.
    private fun trimLog() {
        val f = HostFiles.tomatoLog(c)
        if (f.length() > 2L * 1024 * 1024) f.writeText("")
    }

    fun stop() {
        stopped = true
        proc?.destroy()
    }
}
