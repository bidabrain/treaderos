import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// 独立版本号在 version.properties；CI 上 versionCode 加运行序号，保证能覆盖安装。
// The standalone version lives in version.properties; on CI the run number is added to versionCode so each release
// installs over the previous one.
val versionProps = Properties().apply { rootProject.file("version.properties").inputStream().use { load(it) } }
val baseCode = versionProps.getProperty("versionCode").toInt()
val runNumber = System.getenv("GITHUB_RUN_NUMBER")?.toIntOrNull() ?: 0

// 发布版签名用收据夹客户端自己的 keystore（别名 receipts），不和安卓宿主共用：CI 用环境变量 RECEIPTS_KEYSTORE 指过来
// （从 Secret RECEIPTS_KEYSTORE_BASE64 还原），本机默认 ~/.android/treaderos-receipts.keystore。找不到就只能编调试版。
// Release signing uses the client's own keystore (alias receipts), not shared with the Android host: CI points
// RECEIPTS_KEYSTORE at the one restored from the RECEIPTS_KEYSTORE_BASE64 secret; locally it defaults to
// ~/.android/treaderos-receipts.keystore. Without it only debug builds work.
val releaseKeystore = file(System.getenv("RECEIPTS_KEYSTORE") ?: "${System.getProperty("user.home")}/.android/treaderos-receipts.keystore")

android {
    namespace = "com.treaderos.receipts"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.treaderos.receipts"
        minSdk = 26
        targetSdk = 35
        versionCode = baseCode + runNumber
        versionName = versionProps.getProperty("versionName")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        create("fixed") {
            storeFile = releaseKeystore
            storePassword = System.getenv("RECEIPTS_KEYSTORE_PASSWORD") ?: "android"
            keyAlias = "receipts"
            keyPassword = System.getenv("RECEIPTS_KEYSTORE_PASSWORD") ?: "android"
        }
    }

    buildTypes {
        debug {
            // 调试版也带 x86_64，模拟器上能跑。/ Debug builds carry x86_64 too, for the emulator.
            ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
        }
        release {
            ndk { abiFilters += listOf("arm64-v8a") }
            isMinifyEnabled = false
            if (releaseKeystore.exists()) signingConfig = signingConfigs.getByName("fixed")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    buildFeatures {
        compose = true
        buildConfig = true
    }
    packaging {
        jniLibs { useLegacyPackaging = false }
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    val camerax = "1.4.1"
    implementation("androidx.camera:camera-core:$camerax")
    implementation("androidx.camera:camera-camera2:$camerax")
    implementation("androidx.camera:camera-lifecycle:$camerax")
    implementation("androidx.camera:camera-view:$camerax")
    implementation("androidx.work:work-runtime-ktx:2.10.0")
    implementation("androidx.exifinterface:exifinterface:1.3.7")
    // 找纸张边缘、拉正、去阴影。/ Paper edges, flattening and shadow removal.
    implementation("org.opencv:opencv:4.10.0")
    // 扫“连接手机”页的二维码。/ Scanning the "connect phone" QR code.
    implementation("com.google.zxing:core:3.5.3")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    // 模拟器上跑的：找纸、拉正、去阴影（OpenCV 只能在安卓上跑）。/ On an emulator: paper finding, flattening and
    // shadow removal (OpenCV runs only on Android).
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
}
