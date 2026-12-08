import java.net.URI
import java.security.MessageDigest
import java.util.Properties
import java.util.zip.ZipFile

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

// 发布版签名用安卓宿主自己的 keystore（别名 host）：CI 用环境变量 HOST_KEYSTORE 指过来（从 Secret HOST_KEYSTORE_BASE64
// 还原），本机默认 ~/.android/treaderos-host.keystore。找不到就只能编调试版，不会悄悄换钥匙。
// Release signing uses the Android host's own keystore (alias host): CI points HOST_KEYSTORE at the one restored from
// the HOST_KEYSTORE_BASE64 secret; locally it defaults to ~/.android/treaderos-host.keystore. Without it only debug
// builds work, so a release never silently changes key.
val releaseKeystore = file(System.getenv("HOST_KEYSTORE") ?: "${System.getProperty("user.home")}/.android/treaderos-host.keystore")

/* ---- 下载的依赖 / Downloaded dependencies ---- */

// nodejs-mobile（官方，Node 18）版本和 SHA-256 写死，验证过再升级。/ nodejs-mobile (official, Node 18) is pinned by
// version and SHA-256; upgrade only after checking.
val nodeMobileVersion = "18.20.4"
val nodeMobileUrl = "https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v$nodeMobileVersion/nodejs-mobile-v$nodeMobileVersion-android.zip"
val nodeMobileSha = "bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af"

// 番茄下载器安卓版（MIT）跟上游最新发布：编译时问 GitHub 最新版本和这个文件的 SHA-256，下载后照样校验。
// 环境变量 TOMATO_VERSION（如 2.5.1）指定版本；GITHUB_TOKEN 有就带上，免得匿名查询被限次。
// The Tomato downloader's Android build (MIT) follows upstream's latest release: the build asks GitHub for the newest
// version and the file's SHA-256, and checks the download against it. TOMATO_VERSION (such as 2.5.1) picks a version;
// GITHUB_TOKEN, when set, is sent so anonymous lookups are not rate-limited.
data class TomatoRelease(val version: String, val url: String, val sha: String)

fun tomatoRelease(): TomatoRelease {
    val want = System.getenv("TOMATO_VERSION")?.trim()?.removePrefix("v").orEmpty()
    val api = "https://api.github.com/repos/zhongbai2333/Tomato-Novel-Downloader/releases/" +
        if (want.isEmpty()) "latest" else "tags/v$want"
    val conn = URI(api).toURL().openConnection()
    conn.setRequestProperty("Accept", "application/vnd.github+json")
    System.getenv("GITHUB_TOKEN")?.takeIf { it.isNotBlank() }?.let { conn.setRequestProperty("Authorization", "Bearer $it") }
    val rel = groovy.json.JsonSlurper().parseText(conn.getInputStream().use { it.readBytes().toString(Charsets.UTF_8) }) as Map<*, *>
    val version = (rel["tag_name"] as String).removePrefix("v")
    val asset = (rel["assets"] as List<*>).map { it as Map<*, *> }
        .firstOrNull { it["name"] == "TomatoNovelDownloader-Android_arm64-v$version" }
        ?: throw GradleException("Tomato $version: no Android arm64 build in the release")
    val sha = (asset["digest"] as? String)?.removePrefix("sha256:")
        ?: throw GradleException("Tomato $version: the release gives no SHA-256")
    return TomatoRelease(version, asset["browser_download_url"] as String, sha)
}

val downloads = layout.buildDirectory.dir("downloads")
val nodeDir = layout.buildDirectory.dir("generated/nodejs-mobile")
val jniDir = layout.buildDirectory.dir("generated/jniLibs")
val hostAssets = layout.buildDirectory.dir("generated/hostAssets")

fun sha256(f: File): String =
    MessageDigest.getInstance("SHA-256").digest(f.readBytes()).joinToString("") { "%02x".format(it) }

// 下载到 build/downloads，校验不对就删掉并失败。/ Download into build/downloads; a wrong checksum deletes the file and
// fails.
fun fetch(url: String, sha: String, name: String): File {
    val out = downloads.get().file(name).asFile
    if (out.exists() && sha256(out) == sha) return out
    out.parentFile.mkdirs()
    URI(url).toURL().openStream().use { input -> out.outputStream().use { input.copyTo(it) } }
    val got = sha256(out)
    if (got != sha) {
        out.delete()
        throw GradleException("$name: SHA-256 $got, expected $sha")
    }
    return out
}

// 头文件给 CMake，libnode.so 按 ABI 放进 jniLibs。/ Headers for CMake; libnode.so per ABI into jniLibs.
val nodeMobile = tasks.register("nodeMobile") {
    outputs.dir(nodeDir)
    outputs.dir(jniDir.map { it.dir("node") })
    doLast {
        val zip = fetch(nodeMobileUrl, nodeMobileSha, "nodejs-mobile-$nodeMobileVersion.zip")
        val headers = nodeDir.get().asFile
        val libs = jniDir.get().dir("node").asFile
        ZipFile(zip).use { z ->
            for (e in z.entries()) {
                if (e.isDirectory) continue
                val target = when {
                    e.name.startsWith("include/") -> File(headers, e.name)
                    e.name.startsWith("bin/") && e.name.endsWith("/libnode.so") -> File(libs, e.name.removePrefix("bin/"))
                    else -> null
                } ?: continue
                if (target.exists() && target.length() == e.size) continue
                target.parentFile.mkdirs()
                z.getInputStream(e).use { input -> target.outputStream().use { input.copyTo(it) } }
            }
        }
    }
}

// 番茄下载器是可执行文件，起名 libtomato.so 才会被装到 nativeLibraryDir（安卓 10 起只有那里能执行）。只有 arm64 版；
// 调试版也放进 x86_64 目录，模拟器靠自带的 ARM 转译运行它。
// The Tomato downloader is an executable named libtomato.so so it lands in nativeLibraryDir (from Android 10 the only
// place that may execute). It exists for arm64 only; debug builds also put it in the x86_64 folder, where the
// emulator runs it through its ARM translation.
val tomatoBinary = tasks.register("tomatoBinary") {
    outputs.dir(jniDir.map { it.dir("tomato") })
    // 每次都问一遍最新版本（下过的同一版本按 SHA-256 直接复用，不重下）。/ Ask for the latest version every build (a
    // version already downloaded is reused by its SHA-256, not fetched again).
    outputs.upToDateWhen { false }
    doLast {
        val rel = tomatoRelease()
        logger.lifecycle("Tomato downloader ${rel.version}")
        val bin = fetch(rel.url, rel.sha, "tomato-${rel.version}")
        for (abi in listOf("arm64-v8a", "x86_64")) {
            val target = jniDir.get().file("tomato/$abi/libtomato.so").asFile
            target.parentFile.mkdirs()
            bin.copyTo(target, overwrite = true)
        }
    }
}

// Tailscale Funnel 的 tos-funnel（host/tsfunnel，Go）：编成静态的 Linux 程序，起名 libtsfunnel.so 放进 nativeLibraryDir
// 才能执行（和番茄下载器一样）。arm64 给真机，x86_64 给模拟器。机器上没有 Go 就跳过，宿主面板会说“没有 tos-funnel”。
// tos-funnel for Tailscale Funnel (host/tsfunnel, Go): built as a static Linux program named libtsfunnel.so in
// nativeLibraryDir so it may execute (like the Tomato downloader); arm64 for phones, x86_64 for the emulator. Skipped
// without Go on the machine; the host panel then says there is no tos-funnel.
val tsfunnelBinary = tasks.register("tsfunnelBinary") {
    val src = rootProject.file("../tsfunnel")
    inputs.dir(src)
    outputs.dir(jniDir.map { it.dir("tsfunnel") })
    doLast {
        val go = listOf("go", "go.exe").firstOrNull { name ->
            System.getenv("PATH").orEmpty().split(File.pathSeparator).any { File(it, name).canExecute() }
        }
        if (go == null) {
            logger.warn("Go not found: the APK ships without tos-funnel (Tailscale Funnel)")
            return@doLast
        }
        for ((abi, arch) in listOf("arm64-v8a" to "arm64", "x86_64" to "amd64")) {
            val target = jniDir.get().file("tsfunnel/$abi/libtsfunnel.so").asFile
            target.parentFile.mkdirs()
            val pb = ProcessBuilder(go, "build", "-trimpath", "-ldflags", "-s -w", "-o", target.absolutePath, ".")
                .directory(src).inheritIO()
            pb.environment().putAll(mapOf("GOOS" to "linux", "GOARCH" to arch, "CGO_ENABLED" to "0"))
            check(pb.start().waitFor() == 0) { "go build tos-funnel ($arch) failed" }
        }
    }
}

/* ---- 宿主代码 / Host code ---- */

// host/src、panel 和只装安卓要的 npm 依赖（sharp 的 WebAssembly 版、控制 WebView 用的 playwright-core；不要 noVNC）打成
// assets/host.zip，旁边的 host.version 是它的 SHA-256，App 据此判断要不要重新解压。
// host/src, panel and only the npm packages Android needs (sharp's WebAssembly build and playwright-core to drive the
// WebView; no noVNC) zipped into assets/host.zip; host.version next to it is its SHA-256, telling the app when to unpack
// again.
val hostRoot = rootProject.file("..")
val npm = if (System.getProperty("os.name").lowercase().contains("windows")) "npm.cmd" else "npm"
val stage = layout.buildDirectory.dir("hostbundle/host")

val hostStage = tasks.register<Sync>("hostStage") {
    from(hostRoot) {
        include("src/**", "panel/**", "package.json", "package-lock.json")
    }
    into(stage)
    preserve { include("node_modules/**") }
}

val hostNpm = tasks.register<Exec>("hostNpm") {
    dependsOn(hostStage)
    inputs.file(File(hostRoot, "package-lock.json"))
    outputs.dir(stage.map { it.dir("node_modules") })
    workingDir(stage)
    // 先按锁文件装不带可选依赖的那部分，再单独补 sharp 的 WebAssembly 版。/ Install the lockfile without optional
    // packages first, then add sharp's WebAssembly build alone.
    commandLine(npm, "ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund")
    doLast {
        project.exec {
            workingDir(stage)
            commandLine(npm, "install", "--no-save", "--force", "--omit=dev", "--omit=optional", "--ignore-scripts",
                "--no-audit", "--no-fund", "@img/sharp-wasm32@0.34.5")
        }
        val nm = stage.get().dir("node_modules").asFile
        File(nm, "@novnc").deleteRecursively()
        File(nm, "@img").listFiles()?.filter { it.name.startsWith("sharp-") && it.name != "sharp-wasm32" }?.forEach { it.deleteRecursively() }
        File(nm, ".bin").deleteRecursively()
        check(File(nm, "@img/sharp-wasm32").isDirectory) { "sharp-wasm32 missing" }
    }
}

val hostZip = tasks.register<Zip>("hostZip") {
    dependsOn(hostNpm)
    from(stage) { into("host") }
    archiveFileName.set("host.zip")
    destinationDirectory.set(hostAssets)
    isPreserveFileTimestamps = false
    isReproducibleFileOrder = true
    doLast {
        val zip = hostAssets.get().file("host.zip").asFile
        hostAssets.get().file("host.version").asFile.writeText(sha256(zip))
    }
}

android {
    namespace = "com.treaderos.host"
    compileSdk = 35
    ndkVersion = "28.2.13676358"

    defaultConfig {
        applicationId = "com.treaderos.host"
        minSdk = 26
        targetSdk = 35
        versionCode = baseCode + runNumber
        versionName = versionProps.getProperty("versionName")
        externalNativeBuild {
            cmake {
                // libnode.so 链接的是共享的 libc++，要一起打包。/ libnode.so links the shared libc++, which must ship too.
                arguments("-DANDROID_STL=c++_shared", "-DNODE_DIR=${nodeDir.get().asFile.absolutePath}", "-DNODE_LIBS=${jniDir.get().dir("node").asFile.absolutePath}")
            }
        }
    }

    signingConfigs {
        create("fixed") {
            storeFile = releaseKeystore
            storePassword = "android"
            keyAlias = "host"
            keyPassword = "android"
        }
    }

    buildTypes {
        debug {
            // 默认带上 x86_64，模拟器也能跑；只给手机装时加 -PphoneOnly，只带 arm64，包小一半。
            // x86_64 is included by default for the emulator; add -PphoneOnly for an arm64-only build half the size,
            // for installing on a phone.
            ndk { abiFilters += if (project.hasProperty("phoneOnly")) listOf("arm64-v8a") else listOf("arm64-v8a", "x86_64") }
        }
        release {
            ndk { abiFilters += listOf("arm64-v8a") }
            if (releaseKeystore.exists()) signingConfig = signingConfigs.getByName("fixed")
            isMinifyEnabled = false
        }
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    // 解压到 nativeLibraryDir：Node 要按路径加载 libnode.so，番茄下载器要能执行。/ Extract into nativeLibraryDir:
    // libnode.so is loaded by path and the Tomato downloader must be executable.
    packaging {
        jniLibs {
            useLegacyPackaging = true
            keepDebugSymbols += "**/libtomato.so"
            keepDebugSymbols += "**/libtsfunnel.so"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    sourceSets["main"].assets.srcDir(hostAssets)
    // libnode.so 由 CMake 作为导入库一起打包。/ libnode.so is packaged by CMake as an imported library.
    sourceSets["main"].jniLibs.srcDir(jniDir.map { it.dir("tomato") })
    sourceSets["main"].jniLibs.srcDir(jniDir.map { it.dir("tsfunnel") })
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

tasks.named("preBuild") { dependsOn(nodeMobile, tomatoBinary, tsfunnelBinary, hostZip) }
tasks.matching { it.name.startsWith("configureCMake") || it.name.startsWith("buildCMake") }.configureEach { dependsOn(nodeMobile) }

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.google.zxing:core:3.5.3")
    implementation("androidx.webkit:webkit:1.12.1")
}
