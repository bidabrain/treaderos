// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// 设置和配对信息。宿主给的设备令牌用 Android Keystore 里的 AES 密钥加密后才存（密钥出不了这台手机），不进系统备份。
// Settings and pairing details. The device token from the host is stored only after encryption with an AES key in the
// Android Keystore (the key never leaves this phone), and is kept out of system backups.
class Prefs(context: Context) {
    private val sp = context.getSharedPreferences("receipts", Context.MODE_PRIVATE)

    /** 宿主的外网地址（或家里填的局域网地址），没有结尾的 /。/ The host's public address (or a LAN one typed at home). */
    var host: String
        get() = sp.getString("host", "") ?: ""
        set(v) = sp.edit().putString("host", v.trim().trimEnd('/')).apply()

    /** 设备“连接手机”二维码里带的局域网地址（只当提示用）。/ The LAN address from the device QR (a hint only). */
    var lanHint: String
        get() = sp.getString("lanHint", "") ?: ""
        set(v) = sp.edit().putString("lanHint", v).apply()

    // 宿主 /v1/lan 给的局域网直连信息。/ LAN-direct details from the host's /v1/lan.
    var lanAddrs: String
        get() = sp.getString("lanAddrs", "") ?: ""
        set(v) = sp.edit().putString("lanAddrs", v).apply()
    var lanPort: Int
        get() = sp.getInt("lanPort", 0)
        set(v) = sp.edit().putInt("lanPort", v).apply()
    var lanCert: String
        get() = sp.getString("lanCert", "") ?: ""
        set(v) = sp.edit().putString("lanCert", v).apply()

    /** 在家走局域网直连。/ Go LAN-direct at home. */
    var useLan: Boolean
        get() = sp.getBoolean("useLan", true)
        set(v) = sp.edit().putBoolean("useLan", v).apply()

    /** 上传图的长边（像素）。/ Long edge of uploaded pictures (pixels). */
    var longEdge: Int
        get() = sp.getInt("longEdge", 2000)
        set(v) = sp.edit().putInt("longEdge", v).apply()

    /** 原图只在 Wi-Fi（不计流量的网络）下传。/ Originals only on Wi-Fi (unmetered networks). */
    var origWifiOnly: Boolean
        get() = sp.getBoolean("origWifiOnly", true)
        set(v) = sp.edit().putBoolean("origWifiOnly", v).apply()

    /** 自动拍：框稳定一秒自己拍。/ Auto shutter once the frame holds still for a second. */
    var autoShoot: Boolean
        get() = sp.getBoolean("autoShoot", true)
        set(v) = sp.edit().putBoolean("autoShoot", v).apply()

    /** 普通缓存上限（MB），收藏不算。/ Normal cache limit (MB); favorites do not count. */
    var cacheMB: Int
        get() = sp.getInt("cacheMB", 500)
        set(v) = sp.edit().putInt("cacheMB", v).apply()

    /** 同步到宿主的哪个序号了。/ The host seq synced up to. */
    var since: Long
        get() = sp.getLong("since", 0)
        set(v) = sp.edit().putLong("since", v).apply()

    var lastSync: Long
        get() = sp.getLong("lastSync", 0)
        set(v) = sp.edit().putLong("lastSync", v).apply()

    var tags: List<String>
        get() = (sp.getString("tags", null) ?: "买菜 餐饮 医疗 交通 家居 其他").split(' ').filter { it.isNotBlank() }
        set(v) = sp.edit().putString("tags", v.joinToString(" ")).apply()

    var deviceId: String
        get() = sp.getString("deviceId", "") ?: ""
        set(v) = sp.edit().putString("deviceId", v).apply()

    /** 设备令牌（解密后）；空是还没配对。/ The device token (decrypted); empty when not paired. */
    var token: String
        get() = sp.getString("token", null)?.let { decrypt(it) } ?: ""
        set(v) {
            if (v.isEmpty()) sp.edit().remove("token").apply() else sp.edit().putString("token", encrypt(v)).apply()
        }

    val paired: Boolean get() = host.isNotEmpty() && sp.contains("token")

    /** 断开这台宿主：令牌、地址、同步位置都清掉。/ Leave this host: token, addresses and sync position cleared. */
    fun forget() {
        sp.edit().remove("token").remove("host").remove("lanAddrs").remove("lanPort").remove("lanCert")
            .remove("since").remove("lastSync").remove("deviceId").remove("lanHint").apply()
    }

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return gen.generateKey()
    }

    private fun encrypt(plain: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        val out = c.iv + c.doFinal(plain.toByteArray())
        return Base64.encodeToString(out, Base64.NO_WRAP)
    }

    private fun decrypt(stored: String): String? = try {
        val all = Base64.decode(stored, Base64.NO_WRAP)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, all, 0, 12))
        String(c.doFinal(all, 12, all.size - 12))
    } catch (e: Exception) {
        null
    }

    companion object {
        private const val ALIAS = "receipts-token"
    }
}
