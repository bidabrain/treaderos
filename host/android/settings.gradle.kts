// TreaderOS 安卓宿主：在安卓手机上跑同一份宿主代码（host/src），设备和应用都不用改。
// TreaderOS Android host: runs the same host code (host/src) on an Android phone; devices and apps stay unchanged.
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "treaderos-host-android"
include(":app")
