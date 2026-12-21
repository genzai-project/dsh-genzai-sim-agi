// 依赖仓库：先国内镜像（本机实测 Aliyun ~1–4MB/s，Maven Central 只有 ~200KB/s），
// 再官方仓库兜底。镜像只是加速，不改 GAV 坐标；换机器/镜像挂了会自动回退。
pluginManagement {
    repositories {
        maven("https://maven.aliyun.com/repository/google")
        maven("https://maven.aliyun.com/repository/central")
        maven("https://maven.aliyun.com/repository/gradle-plugin")
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        maven("https://maven.aliyun.com/repository/google")
        maven("https://maven.aliyun.com/repository/central")
        google()
        mavenCentral()
    }
}

rootProject.name = "GENZAI"
include(":app")
