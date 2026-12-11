// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// 在手机上登录：和宿主同一个进程（:host），把宿主用的那个 WebView 直接显示出来，人在上面登录，Cookie 就留在宿主的浏览器
// 里。点“登录好了”或返回都结束登录模式；宿主那边先结束了（比如在面板里点了“登录好了”），这页自己关掉。
// Sign in on the phone: in the host's process (:host), the WebView the host uses is shown directly so a person signs
// in on it and the cookies stay in the host's browser. 登录好了 (done) or Back ends login mode; when the host ends it
// first (say 登录好了 in the panel), this screen closes by itself.
class LoginActivity : ComponentActivity() {
    private var ending = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val login = LoginWatcher.current
        if (login == null || WebBrowser.view == null) {
            finish()
            return
        }
        val title = TextView(this).apply {
            text = getString(R.string.login_title, login.displayName())
            textSize = 16f
            setTextColor(Color.BLACK)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val done = Button(this).apply {
            text = getString(R.string.login_done)
            setOnClickListener { end() }
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(32, 16, 16, 16)
            setBackgroundColor(Color.WHITE)
            addView(title)
            addView(done)
        }
        val holder = FrameLayout(this)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            fitsSystemWindows = true
            setBackgroundColor(Color.WHITE)
            addView(bar)
            addView(holder, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        setContentView(root)
        WebBrowser.attach(this, holder)
        if (savedInstanceState == null) WebBrowser.load(login.url)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val w = WebBrowser.view
                if (w != null && w.canGoBack()) w.goBack() else end()
            }
        })
        LoginWatcher.onEnded = { if (!isFinishing) finish() }
    }

    // 告诉宿主登录完了（宿主把 Cookie 留着，下次应用要用时接着用）。/ Tell the host the sign-in is over (the cookies
    // stay for the next app use).
    private fun end() {
        if (ending) return
        ending = true
        lifecycleScope.launch {
            withContext(Dispatchers.IO) { HostFiles.panelPost(this@LoginActivity, "/panel/api/browser/login/done", "{}") }
            finish()
        }
    }

    override fun onDestroy() {
        LoginWatcher.onEnded = null
        WebBrowser.detach()
        super.onDestroy()
    }
}
