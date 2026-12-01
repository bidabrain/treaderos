// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.annotation.SuppressLint
import android.net.Uri
import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// 在 App 里打开本机宿主的管理面板（和 Docker 版同一个网页）。App 知道面板密码，先替用户登录，把会话 Cookie 交给
// WebView，手机上不用再输密码。
// The local host's panel inside the app (the same page as the Docker host's). The app knows the panel password, so it
// signs in first and hands the session cookie to the WebView; no typing the password on the phone.
class PanelActivity : ComponentActivity() {
    private val base = "http://127.0.0.1:${HostFiles.PORT}"
    private var pending: ValueCallback<Array<Uri>>? = null

    // 面板里“选择 .tpk”这类文件框：交给系统的文件选择器。/ File inputs in the panel such as "选择 .tpk" go to the
    // system file picker.
    private val pick = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        pending?.onReceiveValue(uris.toTypedArray())
        pending = null
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.webViewClient = WebViewClient()
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                pending?.onReceiveValue(null)
                pending = callback
                pick.launch("*/*")
                return true
            }
        }
        // 外面包一层让开状态栏和手势条。/ A wrapper keeps clear of the status and gesture bars.
        val frame = FrameLayout(this).apply { fitsSystemWindows = true; addView(web) }
        setContentView(frame)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else finish()
            }
        })
        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState)
            return
        }
        lifecycleScope.launch {
            val cookie = withContext(Dispatchers.IO) { HostFiles.panelSignIn(this@PanelActivity) }
            if (cookie != null) {
                CookieManager.getInstance().setCookie(base, "$cookie; Path=/")
                CookieManager.getInstance().flush()
            }
            web.loadUrl("$base/panel/")
        }
    }
}
