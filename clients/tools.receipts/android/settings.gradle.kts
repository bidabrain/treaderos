// 收据夹的安卓客户端：拍收据、在手机上整理好，传到 TreaderOS 宿主上的收据夹应用（apps/tools.receipts）。
// The Receipts Android client: photographs receipts, tidies them on the phone and sends them to the Receipts app on a
// TreaderOS host (apps/tools.receipts).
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
rootProject.name = "treaderos-receipts-android"
include(":app")
