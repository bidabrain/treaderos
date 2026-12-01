// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

// 开机或 App 升级后，如果用户上次让宿主运行着、也没关“开机自动启动”，就把宿主重新启动起来。
// After a reboot or an app upgrade, start the host again if the user last left it running and did not turn off
// start-on-boot.
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
                if (HostFiles.wanted(c) && HostFiles.autostart(c)) HostService.start(c)
            }
        }
    }
}
