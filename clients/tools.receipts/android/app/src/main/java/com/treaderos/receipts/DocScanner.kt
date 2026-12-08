// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.graphics.Bitmap
import android.graphics.PointF
import org.opencv.android.OpenCVLoader
import org.opencv.android.Utils
import org.opencv.core.Core
import org.opencv.core.CvType
import org.opencv.core.Mat
import org.opencv.core.MatOfPoint
import org.opencv.core.MatOfPoint2f
import org.opencv.core.Point
import org.opencv.core.Size
import org.opencv.imgproc.Imgproc
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.roundToInt

// 收据的图像处理都在手机上做（宿主只缩放、切页）：
// - 找纸：缩小、灰度、模糊、Canny 找边、膨胀连上断开的边，取面积最大的轮廓，拟合成四边形；拟合不出四个角就用最小外接
//   矩形；太小（不到画面的 15%）当没找到。
// - 拉正：按四个角做透视变换，宽高取对边的长者，长边不超过设置的像素数。
// - 去阴影：背景估计（膨胀抹掉字、再中值模糊）后用原图除以背景，阴影和纸色一起拉平，再拉伸对比度，结果是灰度。
// All receipt image work runs on the phone (the host only scales and pages):
// - Finding the paper: downscale, gray, blur, Canny edges, dilate to join gaps, take the largest contour and fit a
//   quadrilateral; without four corners use the minimum-area rectangle; anything under 15% of the frame counts as none.
// - Flattening: a perspective warp from the four corners, sized by the longer opposite sides, long edge capped.
// - Shadow removal: estimate the background (dilate away the text, then median blur), divide the picture by it so
//   shadows and paper tint flatten together, then stretch the contrast; the result is gray.
object DocScanner {
    @Volatile private var ready = false

    fun init(): Boolean {
        if (!ready) ready = OpenCVLoader.initLocal()
        return ready
    }

    /** 在灰度 Mat 里找纸，返回四个角（左上、右上、右下、左下，Mat 的坐标）或 null。/ Find the paper in a gray Mat:
     *  four corners (top-left, top-right, bottom-right, bottom-left, in Mat coordinates) or null. */
    fun detect(gray: Mat): List<PointF>? {
        val small = Mat()
        val scale = 480.0 / max(gray.cols(), gray.rows())
        Imgproc.resize(gray, small, Size(gray.cols() * scale, gray.rows() * scale))
        Imgproc.GaussianBlur(small, small, Size(5.0, 5.0), 0.0)
        val edges = Mat()
        Imgproc.Canny(small, edges, 40.0, 120.0)
        Imgproc.dilate(edges, edges, Imgproc.getStructuringElement(Imgproc.MORPH_RECT, Size(5.0, 5.0)))
        val contours = mutableListOf<MatOfPoint>()
        Imgproc.findContours(edges, contours, Mat(), Imgproc.RETR_EXTERNAL, Imgproc.CHAIN_APPROX_SIMPLE)
        val frame = small.cols().toDouble() * small.rows()
        val best = contours.maxByOrNull { Imgproc.contourArea(it) } ?: return null.also { release(small, edges) }
        val area = Imgproc.contourArea(best)
        if (area < frame * 0.15) return null.also { release(small, edges) }
        val c2f = MatOfPoint2f(*best.toArray())
        val approx = MatOfPoint2f()
        Imgproc.approxPolyDP(c2f, approx, 0.02 * Imgproc.arcLength(c2f, true), true)
        val pts: Array<Point> = if (approx.total() == 4L && Imgproc.isContourConvex(MatOfPoint(*approx.toArray()))) {
            approx.toArray()
        } else {
            val r = Imgproc.minAreaRect(c2f)
            arrayOf(Point(), Point(), Point(), Point()).also { r.points(it) }
        }
        release(small, edges)
        return order(pts.map { PointF((it.x / scale).toFloat(), (it.y / scale).toFloat()) })
    }

    /** 整张图里找纸（拍好以后用，缩小了找再放大回去）。/ Find the paper in a whole picture (after a shot). */
    fun detect(bmp: Bitmap): List<PointF>? {
        val rgba = Mat()
        Utils.bitmapToMat(bmp, rgba)
        val gray = Mat()
        Imgproc.cvtColor(rgba, gray, Imgproc.COLOR_RGBA2GRAY)
        val q = detect(gray)
        release(rgba, gray)
        return q?.map { PointF(it.x.coerceIn(0f, bmp.width - 1f), it.y.coerceIn(0f, bmp.height - 1f)) }
    }

    /** 左上、右上、右下、左下。/ Top-left, top-right, bottom-right, bottom-left. */
    fun order(p: List<PointF>): List<PointF> {
        val tl = p.minBy { it.x + it.y }
        val br = p.maxBy { it.x + it.y }
        val tr = p.minBy { it.y - it.x }
        val bl = p.maxBy { it.y - it.x }
        return listOf(tl, tr, br, bl)
    }

    /** 没找到纸时的默认框：四周留 8%。/ The default frame when no paper is found: 8% margins. */
    fun defaultQuad(w: Int, h: Int): List<PointF> {
        val mx = w * 0.08f
        val my = h * 0.08f
        return listOf(PointF(mx, my), PointF(w - mx, my), PointF(w - mx, h - my), PointF(mx, h - my))
    }

    /** 拉正加去阴影，返回灰度图（长边不超过 longEdge）。/ Flatten and remove shadows; returns a gray picture (long
     *  edge at most longEdge). */
    fun process(bmp: Bitmap, quad: List<PointF>, longEdge: Int, enhance: Boolean = true): Bitmap {
        val (tl, tr, br, bl) = order(quad)
        var w = max(dist(tl, tr), dist(bl, br))
        var h = max(dist(tl, bl), dist(tr, br))
        val k = minOf(1.0, longEdge / max(w, h))
        w *= k
        h *= k
        val wi = w.roundToInt().coerceAtLeast(16)
        val hi = h.roundToInt().coerceAtLeast(16)
        val src = MatOfPoint2f(Point(tl.x.toDouble(), tl.y.toDouble()), Point(tr.x.toDouble(), tr.y.toDouble()),
            Point(br.x.toDouble(), br.y.toDouble()), Point(bl.x.toDouble(), bl.y.toDouble()))
        val dst = MatOfPoint2f(Point(0.0, 0.0), Point(wi - 1.0, 0.0), Point(wi - 1.0, hi - 1.0), Point(0.0, hi - 1.0))
        val m = Imgproc.getPerspectiveTransform(src, dst)
        val rgba = Mat()
        Utils.bitmapToMat(bmp, rgba)
        val gray = Mat()
        Imgproc.cvtColor(rgba, gray, Imgproc.COLOR_RGBA2GRAY)
        val full = Mat()
        Imgproc.warpPerspective(gray, full, m, Size(wi.toDouble(), hi.toDouble()), Imgproc.INTER_CUBIC)
        // 四边各切掉一点点，免得带进一条桌面的黑边。/ Trim a sliver off each side so no strip of desk comes along.
        val inset = maxOf(2, (minOf(wi, hi) * 0.006).roundToInt())
        val warped = full.submat(inset, hi - inset, inset, wi - inset).clone()
        full.release()
        val out = if (enhance) flatten(warped) else warped
        val result = Bitmap.createBitmap(warped.cols(), warped.rows(), Bitmap.Config.ARGB_8888)
        val outRgba = Mat()
        Imgproc.cvtColor(out, outRgba, Imgproc.COLOR_GRAY2RGBA)
        Utils.matToBitmap(outRgba, result)
        release(m, rgba, gray, warped, out, outRgba)
        return result
    }

    // 去阴影：除以估计出来的背景，再把纸拉到白、字拉到黑。/ Shadow removal: divide by the estimated background, then
    // stretch paper to white and ink to black.
    private fun flatten(gray: Mat): Mat {
        val bg = Mat()
        val kernel = (max(gray.cols(), gray.rows()) / 60).coerceIn(7, 31)
        Imgproc.dilate(gray, bg, Imgproc.getStructuringElement(Imgproc.MORPH_RECT, Size(kernel.toDouble(), kernel.toDouble())))
        val blur = (kernel * 3) or 1
        Imgproc.medianBlur(bg, bg, minOf(blur, 255))
        val g32 = Mat()
        val b32 = Mat()
        gray.convertTo(g32, CvType.CV_32F)
        bg.convertTo(b32, CvType.CV_32F)
        Core.max(b32, org.opencv.core.Scalar(1.0), b32)
        val ratio = Mat()
        Core.divide(g32, b32, ratio, 255.0)
        val out = Mat()
        ratio.convertTo(out, CvType.CV_8U)
        // 对比度：第 2 百分位当黑、纸色当白。/ Contrast: the 2nd percentile as black, the paper as white.
        val lo = percentile(out, 0.02)
        val hi = percentile(out, 0.6).coerceAtLeast(lo + 30)
        out.convertTo(out, CvType.CV_8U, 255.0 / (hi - lo), -lo * 255.0 / (hi - lo))
        release(bg, g32, b32, ratio)
        return out
    }

    private fun percentile(m: Mat, p: Double): Double {
        val hist = IntArray(256)
        val buf = ByteArray((m.total() * m.channels()).toInt())
        m.get(0, 0, buf)
        for (b in buf) hist[b.toInt() and 0xFF]++
        val target = (buf.size * p).toLong()
        var acc = 0L
        for (i in 0 until 256) {
            acc += hist[i]
            if (acc >= target) return i.toDouble()
        }
        return 255.0
    }

    private fun dist(a: PointF, b: PointF) = hypot((a.x - b.x).toDouble(), (a.y - b.y).toDouble())

    private fun release(vararg m: Mat) = m.forEach { it.release() }
}
