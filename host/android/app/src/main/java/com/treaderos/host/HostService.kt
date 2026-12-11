// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.IBinder
import android.os.PowerManager
import android.os.Process
import java.io.File

// 宿主前台服务，跑在自己的进程（:host）里：解压宿主代码、起番茄下载器、在一个大栈线程里跑 Node。Node 一个进程只能跑
// 一次，所以“停止”就是结束整个 :host 进程；Node 自己退出（崩溃）时也一样，再按“启动”就是新进程。
// The host foreground service, in its own process (:host): unpacks the host code, starts the Tomato downloader and runs
// Node on a large-stack thread. Node runs once per process, so stopping ends the whole :host process; so does Node
// exiting (a crash), and the next start is a new process.
class HostService : Service() {
    private var started = false
    private var wake: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null
    private var tomato: TomatoProcess? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            shutdown()
            return START_NOT_STICKY
        }
        startInForeground()
        if (!started) {
            started = true
            hold()
            watchAddresses()
            WebBrowser.prepareProcess()
            WebBrowser.create(this)
            LoginWatcher.start(this)
            try {
                CdpBridge.start()
            } catch (e: Exception) {
                HostFiles.nodeLog(this).appendText("CDP bridge failed: $e\n")
            }
            Thread(null, { runHost() }, "node", 16L * 1024 * 1024).start()
        }
        return START_STICKY
    }

    private fun startInForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.channel_running), NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val addr = HostFiles.addresses().firstOrNull()?.url ?: "http://127.0.0.1:${HostFiles.PORT}"
        val n = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(getString(R.string.notify_running))
            .setContentText(addr)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFY_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFY_ID, n)
        }
    }

    // 熄屏后也要接设备的请求：拿着 CPU 和 Wi-Fi 锁。/ Devices call in with the screen off too: hold CPU and Wi-Fi locks.
    @Suppress("DEPRECATION")
    private fun hold() {
        wake = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "treaderos:host")
            .apply { setReferenceCounted(false); acquire() }
        val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
        wifi = applicationContext.getSystemService(WifiManager::class.java)
            .createWifiLock(mode, "treaderos:host")
            .apply { setReferenceCounted(false); acquire() }
    }

    // 局域网直连：每 30 秒把手机当前的 Wi-Fi、热点地址写进 host/lan-addr.txt，宿主经公网告诉设备去哪连（换网络跟着
    // 变，Node 自己在安卓上常常读不到网卡）。/ LAN direct: every 30 seconds the phone's current Wi-Fi and hotspot
    // addresses go into host/lan-addr.txt, which the host passes to devices over the public route (following network
    // changes; Node itself often cannot read the interfaces on Android).
    private fun watchAddresses() {
        val file = File(HostFiles.data(this), "host/lan-addr.txt")
        Thread({
            var last = ""
            while (true) {
                try {
                    val now = HostFiles.addresses().joinToString(",") { it.ip }
                    if (now != last) {
                        file.parentFile?.mkdirs()
                        file.writeText(now)
                        last = now
                    }
                } catch (_: Exception) {
                }
                try {
                    Thread.sleep(30_000)
                } catch (_: InterruptedException) {
                    return@Thread
                }
            }
        }, "lan-addr").apply { isDaemon = true }.start()
    }

    private fun runHost() {
        val log = HostFiles.nodeLog(this)
        val code = try {
            val main = HostFiles.unpackHost(this)
            val data = HostFiles.data(this).apply { mkdirs() }
            HostFiles.seedTomatoSettings(this)
            tomato = TomatoProcess(this).also { it.start() }
            val tmp = File(cacheDir, "node").apply { mkdirs() }
            val env = arrayOf(
                "DATA_DIR=${data.absolutePath}",
                "PORT=${HostFiles.PORT}",
                "LAN_ADDRESS_FILE=${File(data, "host/lan-addr.txt").absolutePath}",
                "ADMIN_PASSWORD=${HostFiles.password(this)}",
                "HOME=${filesDir.absolutePath}",
                "TMPDIR=${tmp.absolutePath}",
                // 手机上没有这些程序：对应的功能报“这个宿主没有”。/ The phone lacks these programs: those features
                // report that this host has none.
                "CLOUDFLARED=/nonexistent/cloudflared",
                // Tailscale Funnel：tos-funnel 在 nativeLibraryDir（网卡、DNS、证书由它里面的 androidbin 处理）。
                // Tailscale Funnel: tos-funnel sits in nativeLibraryDir (its androidbin handles interfaces, DNS and
                // certificates).
                "TSFUNNEL=${File(applicationInfo.nativeLibraryDir, "libtsfunnel.so").absolutePath}",
                // 手机当前网络的 DNS：tos-funnel 接不上系统解析服务时先问它们。/ The phone's current DNS servers,
                // asked first when tos-funnel cannot reach the system resolver.
                "TOS_DNS=${HostFiles.dnsServers(this)}",
                "PYTHON=/nonexistent/python3",
                "TZ=${java.util.TimeZone.getDefault().id}",
                // 宿主自己的日志在面板里看；不再逐行写进 host.log，免得一直变大。/ The host's own logs are in the panel;
                // not copying every line into host.log keeps it from growing forever.
                "LOG_STDOUT=0",
                // 浏览器用 App 里的 WebView。/ The browser is the app's WebView.
                "TOS_WEBVIEW=1",
            )
            // 用真实路径：/data/user/0 是 /data/data 的链接，main.js 拿自己的真实路径和 argv[1] 比，对不上就不启动。
            // The real path: /data/user/0 links to /data/data, and main.js compares its real path with argv[1],
            // starting nothing on a mismatch.
            NodeBridge.run(arrayOf("node", main.canonicalPath), env, log.absolutePath)
        } catch (e: Throwable) {
            log.appendText("\nAndroid host failed to start: $e\n")
            -1
        }
        log.appendText("\nNode exited with code $code\n")
        shutdown()
    }

    private fun shutdown() {
        tomato?.stop()
        try {
            wake?.release()
            wifi?.release()
        } catch (_: Exception) {
        }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        // Node 不能在同一进程里再起一次：结束 :host 进程。稍等一下，让系统先记下服务已停，免得当成意外退出又拉起来。
        // Node cannot start twice in one process: end :host, a moment later so the system records the service as
        // stopped first instead of restarting it as a crash.
        Handler(Looper.getMainLooper()).postDelayed({ Process.killProcess(Process.myPid()) }, 500)
    }

    companion object {
        const val ACTION_STOP = "com.treaderos.host.STOP"
        private const val CHANNEL = "host"
        private const val NOTIFY_ID = 1

        fun start(c: Context) {
            HostFiles.setWanted(c, true)
            c.startForegroundService(Intent(c, HostService::class.java))
        }

        fun stop(c: Context) {
            HostFiles.setWanted(c, false)
            c.startService(Intent(c, HostService::class.java).setAction(ACTION_STOP))
        }
    }
}
