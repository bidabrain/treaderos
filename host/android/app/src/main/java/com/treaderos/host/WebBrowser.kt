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
import androidx.webkit.UserAgentMetadata
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature

// 宿主的“浏览器”：:host 进程里一个不显示的 WebView（系统自带的 Chromium 内核），开着远程调试，宿主经 CDP
// （Playwright）控制它。手机上没有桌面 Chromium，这就是替代品。用“桌面版网站”模式（见 desktopSite），按 1280×900 的
// 桌面窗口排版，网站给的页面和 Docker 宿主里的浏览器一样。登录时同一个 WebView 挪进 LoginActivity 显示出来，人直接在
// 手机上操作。
// The host's "browser": a hidden WebView (the system's Chromium engine) in the :host process with remote debugging
// on, driven by the host over CDP (Playwright). It stands in for desktop Chromium, which phones lack. It runs in
// "desktop site" mode (see desktopSite) laid out as a 1280x900 desktop window, so sites serve the same pages as to the
// Docker host's browser. For a sign-in the same WebView moves into LoginActivity so a person works on it directly on
// the phone.
@SuppressLint("StaticFieldLeak")
object WebBrowser {
    private const val DESKTOP_W = 1280
    private const val DESKTOP_H = 900
    private var width = 1280
    private var height = 900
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
            // 按 1280×900 的桌面窗口排版（换成像素）。/ Lay out as a 1280x900 desktop window (in pixels).
            c.resources.displayMetrics.density.let { width = (DESKTOP_W * it).toInt(); height = (DESKTOP_H * it).toInt() }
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
            desktopSite(s)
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

    // 桌面版网站，和手机 Chrome 菜单里勾“桌面版网站”一样：UA 换成 Linux 桌面 Chrome 的写法，Client Hints 用安卓的
    // 正式接口一起改成 Linux、非移动设备，两边一致；版本号、品牌还是 WebView 自己的。网站给桌面版页面（小红书才有
    // 登录码和应用要读的数据），和 Docker 宿主里的浏览器拿到的一样。
    // The desktop site, as when ticking "Desktop site" in mobile Chrome's menu: the UA takes the Linux desktop Chrome
    // form and the client hints, through Android's official API, say Linux and not mobile, so both agree; the version
    // and brands stay the WebView's own. Sites serve desktop pages (only there does Xiaohongshu show a sign-in code
    // and the data the app reads), the same as the Docker host's browser gets.
    private fun desktopSite(s: WebSettings) {
        val ver = Regex("Chrome/([\\d.]+)").find(s.userAgentString)?.groupValues?.get(1) ?: "130.0.0.0"
        val major = ver.substringBefore('.')
        s.userAgentString = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/$major.0.0.0 Safari/537.36"
        if (WebViewFeature.isFeatureSupported(WebViewFeature.USER_AGENT_METADATA)) {
            val meta = UserAgentMetadata.Builder(WebSettingsCompat.getUserAgentMetadata(s))
                .setPlatform("Linux")
                .setPlatformVersion("")
                .setModel("")
                .setMobile(false)
                .setArchitecture("x86")
                .setBitness(64)
                .build()
            WebSettingsCompat.setUserAgentMetadata(s, meta)
        }
    }

    // 没挂到窗口上也给它桌面窗口的大小；定时器照常跑。/ Give it the desktop window's size even off-window; timers keep
    // running.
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
