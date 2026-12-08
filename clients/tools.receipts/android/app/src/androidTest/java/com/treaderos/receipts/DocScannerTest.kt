// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.PointF
import android.graphics.RadialGradient
import android.graphics.Shader
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.BeforeClass
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import kotlin.math.hypot

// 合成一张斜着放在深色桌面上、半边有阴影的收据：找得到四个角，拉正后比例对、纸是白的、字是黑的、阴影拉平了。
// 结果图存在应用的 files/scan-test/ 里，可以 adb 拉出来看。
// A synthetic receipt lying at an angle on a dark desk with a shadow over half of it: the corners are found, and the
// flattened result has the right proportions, white paper, black text and an even background. Pictures are saved in
// the app's files/scan-test/ for a look via adb.
@RunWith(AndroidJUnit4::class)
class DocScannerTest {
    companion object {
        @BeforeClass
        @JvmStatic
        fun load() = assertTrue("OpenCV loads", DocScanner.init())
    }

    private val out = File(InstrumentationRegistry.getInstrumentation().targetContext.filesDir, "scan-test").apply { mkdirs() }
    private val corners = listOf(PointF(250f, 210f), PointF(870f, 260f), PointF(905f, 1250f), PointF(190f, 1205f))

    private fun receipt(): Bitmap {
        val b = Bitmap.createBitmap(600, 1000, Bitmap.Config.ARGB_8888)
        val c = Canvas(b)
        c.drawColor(Color.rgb(246, 244, 238))
        val ink = Paint().apply { color = Color.rgb(30, 30, 30) }
        var y = 60f
        while (y < 940f) {
            c.drawRect(40f, y, if ((y / 50).toInt() % 3 == 0) 560f else 380f, y + 18f, ink)
            y += 50f
        }
        return b
    }

    private fun scene(): Bitmap {
        val b = Bitmap.createBitmap(1100, 1450, Bitmap.Config.ARGB_8888)
        val c = Canvas(b)
        c.drawColor(Color.rgb(60, 52, 46))
        val m = Matrix()
        val src = floatArrayOf(0f, 0f, 600f, 0f, 600f, 1000f, 0f, 1000f)
        val dst = corners.flatMap { listOf(it.x, it.y) }.toFloatArray()
        m.setPolyToPoly(src, 0, dst, 0, 4)
        c.drawBitmap(receipt(), m, Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG))
        // 左下角一大片阴影。/ A large shadow over the lower left.
        val shade = Paint().apply { shader = RadialGradient(250f, 1150f, 650f, Color.argb(150, 0, 0, 0), Color.TRANSPARENT, Shader.TileMode.CLAMP) }
        c.drawRect(0f, 0f, 1100f, 1450f, shade)
        return b
    }

    private fun save(b: Bitmap, name: String) = Store.writeJpeg(b, File(out, name), 90)

    @Test
    fun findsTheCornersFlattensAndCleans() {
        val photo = scene()
        save(photo, "0-photo.jpg")
        val q = DocScanner.detect(photo)
        assertNotNull("paper found", q)
        for ((got, want) in q!!.zip(corners)) assertTrue("corner $got near $want", hypot((got.x - want.x).toDouble(), (got.y - want.y).toDouble()) < 25)

        val flat = DocScanner.process(photo, q, 2000)
        save(flat, "1-flat.jpg")
        val ratio = flat.height.toDouble() / flat.width
        // 宽高取对边里长的那条，斜放时比例会偏一点。/ Width and height take the longer opposite side, so a tilted
        // shot shifts the ratio a little.
        assertTrue("portrait receipt, got $ratio", ratio in 1.3..1.8)
        // 纸（字中间的空白）在亮处和阴影里都接近白色；字接近黑色。/ Paper between lines is near white both in the light
        // and in the shadow; text is near black.
        fun luma(x: Double, y: Double): Int {
            val p = flat.getPixel((x * flat.width).toInt(), (y * flat.height).toInt())
            return (Color.red(p) + Color.green(p) + Color.blue(p)) / 3
        }
        val paperLight = luma(0.85, 0.08)
        val paperShadow = luma(0.85, 0.9)
        val text = luma(0.3, 0.069)
        assertTrue("paper in light $paperLight", paperLight > 215)
        assertTrue("paper in shadow $paperShadow", paperShadow > 200)
        assertTrue("text $text", text < 90)
        // 长边限制。/ Long edge cap.
        val small = DocScanner.process(photo, q, 800)
        assertTrue(maxOf(small.width, small.height) <= 800)
    }

    @Test
    fun noPaperGivesNull() {
        val b = Bitmap.createBitmap(800, 1000, Bitmap.Config.ARGB_8888)
        Canvas(b).drawColor(Color.rgb(90, 90, 90))
        assertTrue(DocScanner.detect(b) == null)
    }
}
