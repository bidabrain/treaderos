// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.io.File

// 看宿主要不要在手机上登录：宿主进登录模式时写 data/host/webview-login.json，结束时删掉。出现了就打开 LoginActivity，
// 同时发一条通知（App 不在前台时系统不让直接弹页面，点通知进去）；消失了就关掉登录页和通知。
// Watches whether the host wants a sign-in on the phone: the host writes data/host/webview-login.json in login mode and
// deletes it afterwards. When it appears, LoginActivity opens and a notification is posted too (the system blocks
// opening screens while the app is in the background, so the notification leads there); when it goes, both close.
object LoginWatcher {
    data class Login(val app: String, val name: String, val url: String, val t: Long)

    @Volatile var current: Login? = null
        private set
    var onEnded: (() -> Unit)? = null

    private const val CHANNEL = "login"
    private const val NOTIFY_ID = 2
    private val main = Handler(Looper.getMainLooper())

    fun start(c: Context) {
        val file = File(HostFiles.data(c), "host/webview-login.json")
        val tick = object : Runnable {
            override fun run() {
                val now = try {
                    if (file.exists()) JSONObject(file.readText()).let { Login(it.getString("app"), it.optString("name", it.getString("app")), it.getString("url"), it.optLong("t")) } else null
                } catch (_: Exception) {
                    null
                }
                if (now != null && now.t != current?.t) {
                    current = now
                    show(c, now)
                } else if (now == null && current != null) {
                    current = null
                    c.getSystemService(NotificationManager::class.java).cancel(NOTIFY_ID)
                    onEnded?.invoke()
                }
                main.postDelayed(this, 1000)
            }
        }
        main.post(tick)
    }

    private fun show(c: Context, login: Login) {
        val intent = Intent(c, LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val nm = c.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "需要登录", NotificationManager.IMPORTANCE_HIGH))
        val pi = PendingIntent.getActivity(c, 1, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        nm.notify(
            NOTIFY_ID,
            Notification.Builder(c, CHANNEL)
                .setSmallIcon(R.drawable.ic_notify)
                .setContentTitle("在手机上登录${login.name}")
                .setContentText("点这里打开登录页，登好了点“登录好了”")
                .setContentIntent(pi)
                .setAutoCancel(true)
                .build(),
        )
        // App 在前台（比如正看着面板）时直接打开。/ Open it directly while the app is in front (say on the panel).
        try {
            c.startActivity(intent)
        } catch (_: Exception) {
        }
    }
}
