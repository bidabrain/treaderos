// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.Process
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket

// 把本机 127.0.0.1:9223 转到 WebView 的调试 socket（抽象地址 webview_devtools_remote_<pid>）。宿主的 Node 18 连不了
// 抽象 socket（libuv 会把开头的 \0 当成字符串结尾），所以由这里转一下，宿主经这个端口用 CDP 控制 WebView。
// Relays 127.0.0.1:9223 to the WebView's debugging socket (abstract address webview_devtools_remote_<pid>). The host's
// Node 18 cannot reach abstract sockets (libuv takes the leading \0 for the end of the string), so this relays it and
// the host drives the WebView over CDP through this port.
object CdpBridge {
    const val PORT = 9223

    fun start() {
        val name = "webview_devtools_remote_" + Process.myPid()
        val server = ServerSocket(PORT, 16, InetAddress.getByName("127.0.0.1"))
        Thread({
            while (true) {
                val client = try {
                    server.accept()
                } catch (_: Exception) {
                    break
                }
                Thread({ relay(client, name) }, "cdp").apply { isDaemon = true }.start()
            }
        }, "cdp-accept").apply { isDaemon = true }.start()
    }

    private fun relay(client: Socket, name: String) {
        val up = LocalSocket()
        try {
            up.connect(LocalSocketAddress(name, LocalSocketAddress.Namespace.ABSTRACT))
        } catch (_: Exception) {
            client.close()
            up.close()
            return
        }
        val close = {
            try { client.close() } catch (_: Exception) {}
            try { up.close() } catch (_: Exception) {}
        }
        Thread({ pump(up.inputStream, client.getOutputStream()); close() }, "cdp-down").apply { isDaemon = true }.start()
        pump(client.getInputStream(), up.outputStream)
        close()
    }

    private fun pump(from: InputStream, to: OutputStream) {
        val buf = ByteArray(64 * 1024)
        try {
            while (true) {
                val n = from.read(buf)
                if (n < 0) break
                to.write(buf, 0, n)
                to.flush()
            }
        } catch (_: Exception) {
        }
    }
}
