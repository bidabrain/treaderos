// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.NetworkInterface
import java.security.SecureRandom
import java.util.zip.ZipInputStream

// 安卓宿主的文件和地址：宿主代码解压到哪、数据放哪、面板密码、番茄下载器的默认设置、手机在局域网里的地址。
// 两个进程（界面和 :host 服务）都用它，所以状态只放文件，不放内存。
// The Android host's files and addresses: where the host code unpacks, where data lives, the panel password, the
// Tomato downloader's default setting and the phone's LAN addresses. Both processes (the UI and the :host service) use
// it, so state lives in files only.
object HostFiles {
    const val PORT = 8090
    const val TOMATO_PORT = 18423

    fun data(c: Context) = File(c.filesDir, "data")
    fun logs(c: Context) = File(c.filesDir, "logs").apply { mkdirs() }
    fun nodeLog(c: Context) = File(logs(c), "host.log")
    fun tomatoLog(c: Context) = File(logs(c), "tomato.log")
    fun tomatoDir(c: Context) = File(c.filesDir, "tomato")

    // 番茄下载器的书库（书和听书生成的语音）。语音在 `{书名}_audio` 文件夹里，放在书库最上层或书名文件夹里。
    // The Tomato downloader's library (books and the audio made for listening). Audio lives in `{title}_audio` folders
    // at the top of the library or inside a book's folder.
    fun tomatoBooks(c: Context) = File(tomatoDir(c), "books")

    private fun tomatoAudioDirs(c: Context): List<File> {
        val out = ArrayList<File>()
        for (f in tomatoBooks(c).listFiles().orEmpty()) {
            if (!f.isDirectory) continue
            if (f.name.endsWith("_audio")) out.add(f)
            else f.listFiles().orEmpty().filter { it.isDirectory && it.name.endsWith("_audio") }.forEach { out.add(it) }
        }
        return out
    }

    private fun sizeOf(f: File): Long = f.walkTopDown().filter { it.isFile }.sumOf { it.length() }

    /// 书库占用：（书和别的文件，语音）。/ Library usage: (books and other files, audio).
    fun tomatoUsage(c: Context): Pair<Long, Long> {
        val audio = tomatoAudioDirs(c).sumOf { sizeOf(it) }
        return Pair((sizeOf(tomatoBooks(c)) - audio).coerceAtLeast(0), audio)
    }

    /// 只删听书生成的语音，书不动。/ Delete only the audio made for listening; books stay.
    fun clearTomatoAudio(c: Context) = tomatoAudioDirs(c).forEach { it.deleteRecursively() }

    /// 清空整个书库（下载器的设置和登录在书库外面，不动）。/ Empty the whole library (the downloader's settings and
    /// sign-in live outside it and stay).
    fun clearTomatoBooks(c: Context) = tomatoBooks(c).listFiles().orEmpty().forEach { it.deleteRecursively() }
    private fun passwordFile(c: Context) = File(c.filesDir, "admin-password")

    // 用户最后一次是点了“启动”还是“停止”：开机或 App 升级后据此决定要不要自动启动。宿主崩溃不算停止。
    // Whether the user last tapped Start or Stop: after a reboot or an app upgrade this decides whether to start
    // again. A host crash does not count as stopping.
    private fun wantedFile(c: Context) = File(c.filesDir, "run-wanted")
    private fun noAutostartFile(c: Context) = File(c.filesDir, "no-autostart")

    fun wanted(c: Context) = wantedFile(c).exists()

    fun setWanted(c: Context, on: Boolean) {
        if (on) wantedFile(c).writeText("1") else wantedFile(c).delete()
    }

    /// 开机自动启动，默认开。/ Start on boot; on by default.
    fun autostart(c: Context) = !noAutostartFile(c).exists()

    fun setAutostart(c: Context, on: Boolean) {
        if (on) noAutostartFile(c).delete() else noAutostartFile(c).writeText("1")
    }

    /// 面板密码：第一次用时随机生成 12 位，存在 App 私有目录。/ The panel password: 12 random characters made on
    /// first use, kept in app-private storage.
    @Synchronized
    fun password(c: Context): String {
        val f = passwordFile(c)
        if (f.exists()) f.readText().trim().takeIf { it.length >= 8 }?.let { return it }
        return newPassword(c)
    }

    /// 换一个新密码（宿主重启后生效）。/ Make a new password (takes effect when the host restarts).
    @Synchronized
    fun newPassword(c: Context): String {
        val abc = "abcdefghijkmnpqrstuvwxyz23456789"
        val r = SecureRandom()
        val pw = (1..12).map { abc[r.nextInt(abc.length)] }.joinToString("")
        val f = passwordFile(c)
        val tmp = File(f.path + ".tmp")
        tmp.writeText(pw)
        tmp.renameTo(f)
        return pw
    }

    /// 把 assets/host.zip 解压到 files/host/<版本>/，版本没变就不动，旧版本删掉。返回 main.js 的路径。
    /// Unpack assets/host.zip into files/host/<version>/, skipping it when unchanged and removing old versions.
    /// Returns the path of main.js.
    fun unpackHost(c: Context): File {
        val version = c.assets.open("host.version").bufferedReader().use { it.readText().trim() }.take(16)
        val root = File(c.filesDir, "host")
        val dir = File(root, version)
        val main = File(dir, "host/src/main.js")
        if (!File(dir, ".done").exists()) {
            dir.deleteRecursively()
            val part = File(root, "$version.part")
            part.deleteRecursively()
            ZipInputStream(c.assets.open("host.zip").buffered()).use { zip ->
                while (true) {
                    val e = zip.nextEntry ?: break
                    val out = File(part, e.name)
                    if (!out.canonicalPath.startsWith(part.canonicalPath + File.separator)) continue
                    if (e.isDirectory) {
                        out.mkdirs()
                    } else {
                        out.parentFile?.mkdirs()
                        out.outputStream().use { zip.copyTo(it) }
                    }
                }
            }
            File(part, ".done").writeText(version)
            check(part.renameTo(dir)) { "cannot move $part" }
        }
        root.listFiles()?.filter { it.name != version }?.forEach { it.deleteRecursively() }
        return main
    }

    /// 番茄书库应用的下载器地址默认是 Docker 里的 tomato-downloader；手机上换成本机的。只在还没有设置文件时写。
    /// The Tomato app's downloader address defaults to Docker's tomato-downloader; on the phone it is the local one.
    /// Written only when there is no settings file yet.
    fun seedTomatoSettings(c: Context) {
        val f = File(data(c), "Apps/tomato.books/settings.json")
        if (f.exists()) return
        f.parentFile?.mkdirs()
        f.writeText("{\n  \"server\": \"http://127.0.0.1:$TOMATO_PORT\"\n}\n")
    }

    /// 用面板密码登录本机宿主，返回 tos_session Cookie；失败返回 null。/ Sign in to the local host with the panel
    /// password; returns the tos_session cookie, or null on failure.
    fun panelSignIn(c: Context): String? = try {
        val conn = java.net.URL("http://127.0.0.1:$PORT/panel/api/login").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.connectTimeout = 3000
        conn.readTimeout = 5000
        conn.setRequestProperty("content-type", "application/json")
        conn.setRequestProperty("x-tos-panel", "1")
        conn.outputStream.use { it.write(JSONObject().put("password", password(c)).toString().toByteArray()) }
        if (conn.responseCode == 200) conn.getHeaderField("Set-Cookie")?.substringBefore(';') else null
    } catch (e: Exception) {
        null
    }

    /// 以面板身份 POST 一个面板接口，返回状态码（连不上是 -1）。/ POST a panel API as the panel; returns the status
    /// code (-1 when unreachable).
    fun panelPost(c: Context, path: String, body: String): Int = try {
        val cookie = panelSignIn(c) ?: return -1
        val conn = java.net.URL("http://127.0.0.1:$PORT$path").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.connectTimeout = 3000
        conn.readTimeout = 30000
        conn.setRequestProperty("content-type", "application/json")
        conn.setRequestProperty("x-tos-panel", "1")
        conn.setRequestProperty("cookie", cookie)
        conn.outputStream.use { it.write(body.toByteArray()) }
        conn.responseCode
    } catch (e: Exception) {
        -1
    }

    /// 当前网络的 DNS 服务器（逗号分隔，只要 IPv4），拿不到就是空串。/ The current network's DNS servers
    /// (comma-separated, IPv4 only), or an empty string.
    fun dnsServers(c: Context): String {
        return try {
            val cm = c.getSystemService(android.net.ConnectivityManager::class.java)
            val lp = cm.getLinkProperties(cm.activeNetwork)
            lp?.dnsServers?.filterIsInstance<Inet4Address>()?.mapNotNull { it.hostAddress }?.joinToString(",") ?: ""
        } catch (e: Exception) {
            ""
        }
    }

    // 地址的种类，界面上再换成当前语言的文字。/ Address kinds; the screen turns them into the current language.
    const val HOTSPOT = "hotspot"
    const val WIFI = "Wi-Fi"
    const val WIRED = "wired"

    data class Address(val label: String, val ip: String) {
        val url get() = "http://$ip:$PORT"
    }

    /// 手机在 Wi-Fi 和热点上的 IPv4 地址（设备在“设置 › 宿主”里填这个）；移动数据的地址设备连不到，不列。
    /// The phone's IPv4 addresses on Wi-Fi and its hotspot (what the device enters in Settings › Host); mobile-data
    /// addresses are unreachable for the device and left out.
    fun addresses(): List<Address> {
        val out = mutableListOf<Address>()
        val ifaces = try {
            NetworkInterface.getNetworkInterfaces()?.toList() ?: emptyList()
        } catch (e: Exception) {
            emptyList()
        }
        for (ni in ifaces) {
            try {
                if (!ni.isUp || ni.isLoopback) continue
            } catch (e: Exception) {
                continue
            }
            val name = ni.name.lowercase()
            if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("dummy") || name.startsWith("tun")) continue
            val label = when {
                name.startsWith("ap") || name.startsWith("swlan") || name.startsWith("softap") || name == "wlan1" || name.startsWith("wigig") -> HOTSPOT
                name.startsWith("wlan") -> WIFI
                name.startsWith("eth") -> WIRED
                else -> ni.name
            }
            for (a in ni.inetAddresses) {
                if (a is Inet4Address && !a.isLoopbackAddress && !a.isLinkLocalAddress) out += Address(label, a.hostAddress ?: continue)
            }
        }
        return out.sortedBy { if (it.label == HOTSPOT) 0 else if (it.label == WIFI) 1 else 2 }
    }
}
