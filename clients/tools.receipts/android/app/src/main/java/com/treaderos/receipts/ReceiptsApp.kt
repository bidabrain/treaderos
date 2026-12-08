// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.app.Application
import android.net.ConnectivityManager
import android.net.Network

class ReceiptsApp : Application() {
    lateinit var repo: Repo
        private set

    override fun onCreate() {
        super.onCreate()
        val prefs = Prefs(this)
        val api = Api(prefs)
        repo = Repo(this, prefs, api, Store(this, prefs))
        // 换了网络（回家连上 Wi-Fi）就重新判断走局域网还是外网。/ On a network change (home Wi-Fi joined), re-pick LAN
        // or public.
        getSystemService(ConnectivityManager::class.java)?.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = api.networkChanged()
            override fun onLost(network: Network) = api.networkChanged()
        })
        if (prefs.paired && repo.store.queue.value.isNotEmpty()) repo.kick()
    }
}
