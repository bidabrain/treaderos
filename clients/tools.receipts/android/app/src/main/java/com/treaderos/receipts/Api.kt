// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.KeyStore
import java.security.cert.CertificateFactory
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory

class ApiError(message: String, val status: Int = 0) : Exception(message) {
    /** 网络不通（不是宿主说不行）：过一会儿重试。/ The network failed (not a refusal by the host): retry later. */
    val offline: Boolean get() = status == 0
}

// 和宿主说话。手机用的是一个完整的设备令牌，但这个 App 自己只碰收据夹：所有请求在发出前和白名单比一遍，名单外的
// 直接拦下（应用 id 写死，不跟着服务器给的地址走）。在家时先试局域网直连（只认宿主那张自签名证书），连不上回到外网地址。
// Talking to the host. The phone holds a full device token, but this app only touches Receipts: every request is
// checked against an allow list before it leaves, and anything else is stopped here (the app id is fixed; no address
// handed back by a server is followed). At home it tries LAN-direct first (trusting only the host's self-signed
// certificate) and falls back to the public address.
class Api(private val prefs: Prefs) {
    companion object {
        const val APP = "tools.receipts"
        private const val LAN_REFETCH_MS = 10 * 60_000L

        private val ALLOWED = listOf(
            Regex("^/v1/pair/(start|poll)$"),
            Regex("^/v1/lan(/ping)?$"),
            Regex("^/v1/apps/tools\\.receipts/call/[A-Za-z]{1,32}$"),
            Regex("^/v1/apps/tools\\.receipts/up/[0-9a-f]{32}$"),
            Regex("^/v1/apps/tools\\.receipts/blob/[0-9a-f]{64}$"),
        )

        fun allowed(path: String): Boolean = ALLOWED.any { it.matches(path.substringBefore('?')) }

        /** 用户填的地址整理成 https://x 或 http://x。/ Tidy a typed address into https://x or http://x. */
        fun normalizeHost(s: String): String {
            var h = s.trim().trimEnd('/')
            if (h.isEmpty()) return ""
            if (!h.startsWith("http://") && !h.startsWith("https://")) h = "https://$h"
            return h
        }
    }

    private var lanBase: String? = null
    private var lanSsl: SSLSocketFactory? = null
    private var lanCheckedAt = 0L
    private var lanFetchedAt = 0L   // 这次打开 App 后上次取 /v1/lan 的时间 / When /v1/lan was last fetched this run

    /** 网络变了（Wi-Fi 换了）时调，下次重新判断走哪条路。/ Call on a network change to re-pick the route. */
    fun networkChanged() {
        lanCheckedAt = 0
        lanBase = null
    }

    val viaLan: Boolean get() = lanBase != null

    private fun pinned(pem: String): SSLSocketFactory {
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(pem.byteInputStream())
        val ks = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setCertificateEntry("host", cert)
        }
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(ks) }
        return SSLContext.getInstance("TLS").apply { init(null, tmf.trustManagers, null) }.socketFactory
    }

    // 一分钟内用上次的判断；在家时 ping 局域网地址，通了就走它。都不通时，离上次向宿主要局域网信息超过十分钟（或这次
    // 打开 App 还没要过）就经外网重新要一次再试——宿主换了 IP、换了证书也能跟上，和固件一样。
    // Reuse the last choice for a minute; at home ping the LAN addresses and use one that answers. When none answers
    // and the LAN details are over ten minutes old (or not yet fetched since the app started), fetch them again over
    // the public route and retry, so a host that changed its IP or certificate is picked up, as the firmware does.
    private fun route(): String {
        val now = System.currentTimeMillis()
        if (now - lanCheckedAt < 60_000) return lanBase ?: prefs.host
        lanCheckedAt = now
        lanBase = null
        if (!prefs.useLan || prefs.token.isEmpty()) return prefs.host
        if (tryLan()) return lanBase!!
        if (now - lanFetchedAt >= LAN_REFETCH_MS && refreshLan() && tryLan()) return lanBase!!
        return prefs.host
    }

    private fun tryLan(): Boolean {
        if (prefs.lanPort <= 0 || prefs.lanCert.isEmpty()) return false
        val ssl = try {
            pinned(prefs.lanCert)
        } catch (e: Exception) {
            return false
        }
        for (addr in prefs.lanAddrs.split(',').map { it.trim() }.filter { it.isNotEmpty() }) {
            val base = "https://$addr:${prefs.lanPort}"
            try {
                val (code, _) = raw(base, "GET", "/v1/lan/ping", null, null, true, 1500, ssl)
                if (code == 200) {
                    lanBase = base
                    lanSsl = ssl
                    return true
                }
            } catch (e: Exception) {
                // 这个地址不通，试下一个。/ Not reachable; try the next.
            }
        }
        return false
    }

    // 经外网取 /v1/lan；内容变了才回 true（没变就不必再 ping 一遍）。/ Fetch /v1/lan over the public route; true only
    // when the details changed (otherwise there is no point pinging again).
    private fun refreshLan(): Boolean {
        lanFetchedAt = System.currentTimeMillis()
        if (prefs.host.isEmpty()) return false
        return try {
            val r = raw(prefs.host, "GET", "/v1/lan", null, null, true, 10_000)
            if (r.first != 200) return false
            val j = JSONObject(String(r.second))
            val addrs = j.optString("addrs")
            val port = j.optInt("port")
            val cert = j.optString("cert")
            val changed = addrs != prefs.lanAddrs || port != prefs.lanPort || cert != prefs.lanCert
            prefs.lanAddrs = addrs
            prefs.lanPort = port
            prefs.lanCert = cert
            changed
        } catch (e: Exception) {
            false
        }
    }

    private fun raw(
        base: String, method: String, path: String, body: ByteArray?, type: String?, auth: Boolean, timeout: Int,
        ssl: SSLSocketFactory? = null, sink: File? = null,
    ): Pair<Int, ByteArray> {
        check(allowed(path)) { "blocked: $path" }
        if (base.isEmpty()) throw ApiError("还没连接宿主")
        val conn = URL(base + path).openConnection() as HttpURLConnection
        if (conn is HttpsURLConnection && ssl != null) {
            conn.sslSocketFactory = ssl
            // 证书已经钉住了（只认宿主那一张），局域网地址是 IP，不再比主机名。/ The certificate is pinned (only the
            // host's own), and LAN addresses are IPs, so the host name is not compared.
            conn.hostnameVerifier = javax.net.ssl.HostnameVerifier { _, _ -> true }
        }
        conn.instanceFollowRedirects = false
        conn.connectTimeout = timeout.coerceAtMost(15_000)
        conn.readTimeout = timeout
        conn.requestMethod = method
        if (auth) conn.setRequestProperty("Authorization", "Bearer " + prefs.token)
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", type ?: "application/octet-stream")
            conn.setFixedLengthStreamingMode(body.size)
            conn.outputStream.use { it.write(body) }
        }
        val code = conn.responseCode
        val stream = if (code >= 400) conn.errorStream else conn.inputStream
        if (sink != null && code < 300) {
            val part = File(sink.path + ".part")
            stream.use { input -> part.outputStream().use { input.copyTo(it) } }
            if (!part.renameTo(sink)) {
                sink.delete()
                part.renameTo(sink)
            }
            return code to ByteArray(0)
        }
        val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
        return code to bytes
    }

    private fun friendly(e: Exception): ApiError = when (e) {
        is ApiError -> e
        is UnknownHostException -> ApiError("找不到宿主（没网，或地址不对）")
        is SocketTimeoutException -> ApiError("宿主没有回应（网络慢或宿主没开）")
        is SSLException -> ApiError("和宿主的加密连接没建起来：" + (e.message ?: ""))
        is IOException -> ApiError("连不上宿主：" + (e.message ?: ""))
        else -> ApiError(e.message ?: e.toString())
    }

    private fun errorOf(code: Int, bytes: ByteArray): ApiError {
        val msg = try {
            JSONObject(String(bytes)).optString("error")
        } catch (e: Exception) {
            ""
        }
        return when (code) {
            401 -> ApiError("宿主不认这台手机了（在面板上解除了配对？），到设置里重新连接", 401)
            404 -> ApiError(if (msg.contains("没有这个应用") || msg.contains("no such app")) "宿主上还没装收据夹" else msg.ifEmpty { "宿主上没有这个" }, 404)
            else -> ApiError(msg.ifEmpty { "宿主出错了（HTTP $code）" }, code)
        }
    }

    // 走选好的路；局域网那条断了就马上改走外网再试一次。/ Use the chosen route; if LAN fails, switch to the public
    // address and try once more.
    private suspend fun send(
        method: String, path: String, body: ByteArray?, type: String?, timeout: Int = 60_000, sink: File? = null,
    ): ByteArray = withContext(Dispatchers.IO) {
        val base = route()
        val r = try {
            raw(base, method, path, body, type, true, timeout, if (base == lanBase) lanSsl else null, sink)
        } catch (e: Exception) {
            if (base != lanBase || prefs.host.isEmpty()) throw friendly(e)
            lanBase = null
            try {
                raw(prefs.host, method, path, body, type, true, timeout, null, sink)
            } catch (e2: Exception) {
                throw friendly(e2)
            }
        }
        if (r.first >= 300) throw errorOf(r.first, r.second)
        r.second
    }

    /** 调收据夹 server.js 的一个函数。/ Call one function in Receipts' server.js. */
    suspend fun call(fn: String, args: JSONObject = JSONObject()): JSONObject {
        val body = JSONObject().put("args", args).toString().toByteArray()
        val out = send("POST", "/v1/apps/$APP/call/$fn", body, "application/json")
        val j = JSONObject(String(out))
        return j.optJSONObject("result") ?: JSONObject()
    }

    /** 把一个文件 POST 到 newUpload 给的上传路径。/ POST a file to the upload path newUpload gave. */
    suspend fun upload(path: String, file: File): JSONObject {
        require(path.startsWith("/v1/apps/$APP/up/")) { "bad upload path" }
        val out = send("POST", "$path?name=receipt.jpg", file.readBytes(), "image/jpeg", 120_000)
        return JSONObject(String(out))
    }

    /** 下载 server.js 存的 blob（{$blob: sha}）到文件。/ Download a blob stored by server.js into a file. */
    suspend fun download(blob: JSONObject, dest: File) {
        val sha = blob.optString("\$blob")
        require(Regex("^[0-9a-f]{64}$").matches(sha)) { "bad blob" }
        dest.parentFile?.mkdirs()
        send("GET", "/v1/apps/$APP/blob/$sha", null, null, 120_000, dest)
    }

    // ---- 配对（用户填的地址，还没有令牌）/ Pairing (the typed address, no token yet) ----

    suspend fun pairStart(host: String, name: String, model: String): JSONObject = withContext(Dispatchers.IO) {
        val body = JSONObject().put("name", name).put("model", model).toString().toByteArray()
        val r = try {
            raw(host, "POST", "/v1/pair/start", body, "application/json", false, 20_000)
        } catch (e: Exception) {
            throw friendly(e)
        }
        if (r.first >= 300) throw errorOf(r.first, r.second)
        JSONObject(String(r.second))
    }

    /** 等批准：{status: pending | approved | rejected | expired, token}。/ Wait for approval. */
    suspend fun pairPoll(host: String, pairId: String): JSONObject = withContext(Dispatchers.IO) {
        val body = JSONObject().put("pairId", pairId).toString().toByteArray()
        val r = try {
            raw(host, "POST", "/v1/pair/poll", body, "application/json", false, 20_000)
        } catch (e: Exception) {
            throw friendly(e)
        }
        JSONObject(String(r.second).ifEmpty { "{}" })
    }

    /** 配对后取局域网直连信息；拿不到就先走外网，以后选路时会再要。/ After pairing, fetch the LAN-direct details;
     *  without them the public route is used and routing asks again later. */
    suspend fun fetchLan() = withContext(Dispatchers.IO) {
        refreshLan()
        networkChanged()
    }
}
