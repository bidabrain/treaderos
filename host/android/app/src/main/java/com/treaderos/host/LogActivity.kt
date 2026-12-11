// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.host

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File
import java.io.RandomAccessFile

// 宿主（Node）和番茄下载器输出的最后一段。/ The tail of the host (Node) and Tomato downloader output.
class LogActivity : ComponentActivity() {
    private fun tail(f: File, max: Int = 32 * 1024): String {
        if (!f.exists()) return getString(R.string.log_none)
        RandomAccessFile(f, "r").use { r ->
            val start = (r.length() - max).coerceAtLeast(0)
            r.seek(start)
            val buf = ByteArray((r.length() - start).toInt())
            r.readFully(buf)
            return String(buf, Charsets.UTF_8)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = Color.Black, background = Color.White, surface = Color.White)) {
                var which by remember { mutableStateOf(0) }
                var text by remember { mutableStateOf("") }
                LaunchedEffect(which) {
                    while (true) {
                        val f = if (which == 0) HostFiles.nodeLog(this@LogActivity) else HostFiles.tomatoLog(this@LogActivity)
                        text = withContext(Dispatchers.IO) { tail(f) }
                        delay(2000)
                    }
                }
                Column(Modifier.fillMaxSize().safeDrawingPadding().padding(12.dp)) {
                    Row {
                        OutlinedButton(onClick = { which = 0 }) { Text(stringResource(R.string.log_host).let { if (which == 0) "● $it" else it }) }
                        OutlinedButton(onClick = { which = 1 }, modifier = Modifier.padding(start = 8.dp)) { Text(stringResource(R.string.log_tomato).let { if (which == 1) "● $it" else it }) }
                    }
                    Text(text, fontFamily = FontFamily.Monospace, fontSize = 11.sp, modifier = Modifier.verticalScroll(rememberScrollState()).padding(top = 8.dp))
                }
            }
        }
    }
}
