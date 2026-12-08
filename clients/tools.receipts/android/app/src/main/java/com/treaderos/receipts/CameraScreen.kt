// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
package com.treaderos.receipts

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Matrix
import android.graphics.PointF
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.AspectRatio
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.opencv.core.CvType
import org.opencv.core.Mat
import java.util.concurrent.Executors
import kotlin.math.abs

/** 要相机权限：有了才显示内容。/ Needs the camera permission; shows the content once granted. */
@Composable
fun WithCamera(content: @Composable () -> Unit) {
    val context = LocalContext.current
    var granted by remember { mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted = it }
    LaunchedEffect(Unit) { if (!granted) ask.launch(Manifest.permission.CAMERA) }
    if (granted) content() else Centered {
        Text("要用相机拍收据（只在这个 App 里用，照片不进相册）。", fontSize = 15.sp)
        Spacer(Modifier.size(16.dp))
        PrimaryButton("允许使用相机") { ask.launch(Manifest.permission.CAMERA) }
    }
}

/** 相机取景（3:4，铺满这个框）：analyzer 拿每一帧，capture 给了就能拍。/ A 3:4 viewfinder filling the box: analyzer
 *  gets every frame, capture enables shooting. */
@Composable
fun CameraView(modifier: Modifier, analyzer: ImageAnalysis.Analyzer, capture: ImageCapture? = null) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val exec = remember { Executors.newSingleThreadExecutor() }
    val view = remember { PreviewView(context).apply { scaleType = PreviewView.ScaleType.FIT_CENTER } }
    DisposableEffect(owner) {
        val future = ProcessCameraProvider.getInstance(context)
        future.addListener({
            val provider = future.get()
            val ratio = ResolutionSelector.Builder().setAspectRatioStrategy(AspectRatioStrategy.RATIO_4_3_FALLBACK_AUTO_STRATEGY).build()
            val preview = Preview.Builder().setResolutionSelector(ratio).build().also { it.surfaceProvider = view.surfaceProvider }
            val analysis = ImageAnalysis.Builder().setResolutionSelector(ratio)
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build().also { it.setAnalyzer(exec, analyzer) }
            provider.unbindAll()
            val cases = listOfNotNull(preview, analysis, capture)
            try {
                provider.bindToLifecycle(owner, CameraSelector.DEFAULT_BACK_CAMERA, *cases.toTypedArray())
            } catch (e: Exception) {
                // 没有后置相机（模拟器）就试前置。/ No back camera (an emulator): try the front one.
                runCatching { provider.bindToLifecycle(owner, CameraSelector.DEFAULT_FRONT_CAMERA, *cases.toTypedArray()) }
            }
        }, ContextCompat.getMainExecutor(context))
        onDispose {
            runCatching { future.get().unbindAll() }
            exec.shutdown()
        }
    }
    AndroidView({ view }, modifier)
}

/** 一帧的亮度平面转成竖着的灰度 Mat（按相机转角转正）。/ One frame's luma plane as an upright gray Mat. */
fun lumaMat(image: ImageProxy): Mat {
    val plane = image.planes[0]
    val w = image.width
    val h = image.height
    val buf = plane.buffer
    val row = plane.rowStride
    val bytes = ByteArray(w * h)
    for (y in 0 until h) {
        buf.position(y * row)
        buf.get(bytes, y * w, w)
    }
    val m = Mat(h, w, CvType.CV_8UC1)
    m.put(0, 0, bytes)
    val out = Mat()
    when (image.imageInfo.rotationDegrees) {
        90 -> org.opencv.core.Core.rotate(m, out, org.opencv.core.Core.ROTATE_90_CLOCKWISE)
        180 -> org.opencv.core.Core.rotate(m, out, org.opencv.core.Core.ROTATE_180)
        270 -> org.opencv.core.Core.rotate(m, out, org.opencv.core.Core.ROTATE_90_COUNTERCLOCKWISE)
        else -> return m
    }
    m.release()
    return out
}

/** 拍照：实时框出纸张，框稳定一秒自动拍（设置里能关），也能手按。/ Shooting: the paper is outlined live and shot
 *  automatically once the frame holds still for a second (can be turned off), or by hand. */
@Composable
fun CameraScreen(repo: Repo, onShot: (Captured) -> Unit, onBack: () -> Unit) {
    WithCamera {
        val scope = rememberCoroutineScope()
        var quad by remember { mutableStateOf<List<PointF>?>(null) }   // 0..1 的比例坐标 / In 0..1 fractions
        var busy by remember { mutableStateOf(false) }
        var auto by remember { mutableStateOf(repo.prefs.autoShoot) }
        val queued = repo.store.queue.value.size
        var stableSince by remember { mutableStateOf(0L) }
        var shots by remember { mutableIntStateOf(0) }
        val capture = remember { ImageCapture.Builder().setCaptureMode(ImageCapture.CAPTURE_MODE_MAXIMIZE_QUALITY).build() }
        val context = LocalContext.current

        fun shoot() {
            if (busy) return
            busy = true
            capture.takePicture(ContextCompat.getMainExecutor(context), object : ImageCapture.OnImageCapturedCallback() {
                override fun onCaptureSuccess(image: ImageProxy) {
                    scope.launch {
                        val shot = withContext(Dispatchers.Default) {
                            val rot = image.imageInfo.rotationDegrees
                            val raw = image.toBitmap()
                            image.close()
                            var b = if (rot != 0) Bitmap.createBitmap(raw, 0, 0, raw.width, raw.height, Matrix().apply { postRotate(rot.toFloat()) }, true) else raw
                            val k = 3000f / maxOf(b.width, b.height)
                            if (k < 1f) b = Bitmap.createScaledBitmap(b, (b.width * k).toInt(), (b.height * k).toInt(), true)
                            val q = if (DocScanner.init()) DocScanner.detect(b) else null
                            Captured(b, q ?: DocScanner.defaultQuad(b.width, b.height))
                        }
                        busy = false
                        shots++
                        onShot(shot)
                    }
                }

                override fun onError(e: ImageCaptureException) {
                    busy = false
                }
            })
        }

        val analyzer = remember {
            ImageAnalysis.Analyzer { image ->
                try {
                    if (DocScanner.init()) {
                        val m = lumaMat(image)
                        val q = DocScanner.detect(m)?.map { PointF(it.x / m.cols(), it.y / m.rows()) }
                        m.release()
                        val prev = quad
                        val now = System.currentTimeMillis()
                        // 四个角都动得很少（不到 2%）算稳定。/ Stable when all four corners moved less than 2%.
                        val still = q != null && prev != null && q.zip(prev).all { (a, b) -> abs(a.x - b.x) < 0.02f && abs(a.y - b.y) < 0.02f }
                        stableSince = if (still) (if (stableSince == 0L) now else stableSince) else 0L
                        quad = q
                    }
                } finally {
                    image.close()
                }
            }
        }
        LaunchedEffect(stableSince, auto) {
            if (auto && stableSince > 0) {
                kotlinx.coroutines.delay(1000)
                if (stableSince > 0 && System.currentTimeMillis() - stableSince >= 1000) shoot()
            }
        }

        Column(Modifier.fillMaxSize().background(Color.Black)) {
            Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
                androidx.compose.material3.TextButton(onBack) { Text("‹ 列表", color = Color.White, fontSize = 15.sp) }
                Spacer(Modifier.weight(1f))
                androidx.compose.material3.TextButton({ auto = !auto; repo.prefs.autoShoot = auto }) {
                    Text(if (auto) "自动拍：开" else "自动拍：关", color = Color.White, fontSize = 15.sp)
                }
            }
            // 取景框占剩下的地方，按 3:4 放在中间；快门固定在底下。/ The viewfinder takes the remaining space at 3:4,
            // centred; the shutter stays at the bottom.
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
              Box(Modifier.aspectRatio(3f / 4f, matchHeightConstraintsFirst = true)) {
                CameraView(Modifier.fillMaxSize(), analyzer, capture)
                Canvas(Modifier.fillMaxSize()) {
                    val q = quad ?: return@Canvas
                    val p = Path().apply {
                        moveTo(q[0].x * size.width, q[0].y * size.height)
                        for (i in 1..3) lineTo(q[i].x * size.width, q[i].y * size.height)
                        close()
                    }
                    drawPath(p, Color(0x3300C853))
                    drawPath(p, Color(0xFF00C853), style = Stroke(4.dp.toPx()))
                    for (c in q) drawCircle(Color.White, 9.dp.toPx(), Offset(c.x * size.width, c.y * size.height))
                }
              }
            }
            Text(
                when {
                    busy -> "正在拍…"
                    quad == null -> "把收据放在深色的桌面上，整张都在框里"
                    auto -> "找到收据了，拿稳别动，马上自动拍"
                    else -> "找到收据了，点下面拍"
                },
                color = Color.White, fontSize = 14.sp, modifier = Modifier.fillMaxWidth().padding(12.dp),
            )
            Row(Modifier.fillMaxWidth().padding(bottom = 20.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(if (shots + queued > 0) "这次 $shots 张\n待上传 $queued" else "", color = Color.White, fontSize = 13.sp, modifier = Modifier.weight(1f).padding(start = 20.dp))
                Box(
                    Modifier.size(76.dp).background(Color.White, CircleShape).clickableNoRipple { shoot() },
                    contentAlignment = Alignment.Center,
                ) { Box(Modifier.size(62.dp).background(if (busy) Color.Gray else Color.White, CircleShape).padding(2.dp)) }
                Spacer(Modifier.weight(1f))
            }
        }
    }
}
