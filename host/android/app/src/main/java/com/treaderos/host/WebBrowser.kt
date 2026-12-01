// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.MutableContextWrapper
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature

// 宿主的“浏览器”：:host 进程里一个不显示的 WebView，开着远程调试，宿主经 CDP（Playwright）控制它。手机上没有
// 桌面 Chromium，这就是替代品。它不冒充桌面浏览器：UA、Client Hints、屏幕、触摸都是这台手机的真实情况，前后一致，
// 网站看到的就是一台安卓手机，给的是手机版页面；窗口大小也用手机屏幕的。登录时同一个 WebView 挪进 LoginActivity
// 显示出来，人直接在手机上操作。
// The host's "browser": a hidden WebView in the :host process with remote debugging on, driven by the host over CDP
// (Playwright). It stands in for desktop Chromium, which phones lack. It does not pose as a desktop browser: the UA,
// client hints, screen and touch are this phone's real ones and agree with each other, so sites see an Android phone
// and serve mobile pages; the window is the phone screen's size too. For a sign-in the same WebView moves into
// LoginActivity so a person works on it directly on the phone.
@SuppressLint("StaticFieldLeak")
object WebBrowser {
    private var width = 1080
    private var height = 2200
    var view: WebView? = null
        private set
    private var wrapper: MutableContextWrapper? = null

    private val main = Handler(Looper.getMainLooper())

    // 在 :host 进程第一次用 WebView 之前调用：和界面进程的 WebView 分开数据目录（安卓要求）。
    // Call before the :host process first uses WebView: a data directory apart from the UI process's (Android requires
    // it).
    fun prepareProcess() {
        try {
            WebView.setDataDirectorySuffix("host")
        } catch (_: IllegalStateException) {
        }
        WebView.setWebContentsDebuggingEnabled(true)
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun create(c: Context) {
        main.post {
            if (view != null) return@post
            c.resources.displayMetrics.let { width = it.widthPixels; height = it.heightPixels }
            val ctx = MutableContextWrapper(c.applicationContext)
            val w = WebView(ctx)
            val s = w.settings
            s.javaScriptEnabled = true
            s.domStorageEnabled = true
            s.databaseEnabled = true
            s.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            s.mediaPlaybackRequiresUserGesture = true
            // 和手机 Chrome 一样按网页的 viewport 排版。/ Lay out by the page's viewport, like mobile Chrome.
            s.useWideViewPort = true
            s.loadWithOverviewMode = true
            s.builtInZoomControls = true
            s.displayZoomControls = false
            // 不带 X-Requested-With: <包名>，网站就看不出是 App 里的 WebView。/ Without X-Requested-With: <package> sites
            // cannot tell it is an in-app WebView.
            if (WebViewFeature.isFeatureSupported(WebViewFeature.REQUESTED_WITH_HEADER_ALLOW_LIST)) {
                WebSettingsCompat.setRequestedWithHeaderOriginAllowList(s, emptySet())
            }
            w.webViewClient = WebViewClient()
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(w, true)
            wrapper = ctx
            view = w
            offscreen()
            w.loadUrl("about:blank")
        }
    }

    // 没挂到窗口上也给它手机屏幕的大小，页面排版和屏幕一致；定时器照常跑。/ Give it the phone screen's size even
    // off-window so the layout matches the screen; timers keep running.
    private fun offscreen() {
        val w = view ?: return
        w.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        w.layout(0, 0, width, height)
        w.onResume()
        w.resumeTimers()
    }

    /// 挪进登录页显示（主线程）。/ Move into the sign-in screen (main thread).
    fun attach(a: Activity, parent: ViewGroup) {
        val w = view ?: return
        (w.parent as? ViewGroup)?.removeView(w)
        wrapper?.baseContext = a
        parent.addView(w, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        w.requestFocus()
    }

    /// 从登录页拿回来，继续在后台用（主线程）。/ Take it back from the sign-in screen for background use (main thread).
    fun detach() {
        val w = view ?: return
        (w.parent as? ViewGroup)?.removeView(w)
        wrapper?.baseContext = w.context.applicationContext
        CookieManager.getInstance().flush()
        offscreen()
    }

    fun load(url: String) {
        main.post { view?.loadUrl(url) }
    }
}
