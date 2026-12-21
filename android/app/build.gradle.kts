import java.io.File
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// 版本号只认仓库根的 package.json：1.16.0 → versionCode 11600（major*10000 + minor*100 + patch）。
// 不在 android/ 里另抄一份版本，避免升级时两处不一致。
fun repoVersionName(): String {
    val packageJson = rootProject.file("../package.json")
    val text = if (packageJson.isFile) packageJson.readText(Charsets.UTF_8) else ""
    val match = Regex("\"version\"\\s*:\\s*\"(\\d+\\.\\d+\\.\\d+)\"").find(text)
        ?: error("读不到 package.json 里的 version：${packageJson.absolutePath}")
    return match.groupValues[1]
}

fun versionCodeOf(name: String): Int {
    val parts = name.split(".")
    require(parts.size == 3) { "版本号必须是 x.y.z：$name" }
    val major = parts[0].toInt()
    val minor = parts[1].toInt()
    val patch = parts[2].toInt()
    require(major in 0..9 && minor in 0..99 && patch in 0..99) {
        "版本号超出 versionCode 规则（major 0–9 / minor 0–99 / patch 0–99）：$name"
    }
    return major * 10000 + minor * 100 + patch
}

val genzaiVersionName = (findProperty("genzaiVersionName") as String?) ?: repoVersionName()
val genzaiVersionCode = (findProperty("genzaiVersionCode") as String?)?.toInt() ?: versionCodeOf(genzaiVersionName)

// 签名参数只从仓库外的文件读（默认 <数据根>/mobile/app/signing.properties），
// 密码不进仓库、不进 git、不进构建日志。没有该文件时 release 只产出未签名包。
val signingPropsPath = (findProperty("genzaiSigningProps") as String?)
    ?: System.getenv("GENZAI_SIGNING_PROPS")
    ?: ""
val signingProps = Properties().apply {
    if (signingPropsPath.isNotBlank()) {
        val file = File(signingPropsPath)
        if (file.isFile) file.reader(Charsets.UTF_8).use { load(it) }
    }
}

android {
    namespace = "ai.genzai.mobile"
    compileSdk = 35
    buildToolsVersion = "35.0.0"

    defaultConfig {
        applicationId = "ai.genzai.mobile"
        minSdk = 26
        targetSdk = 35
        versionCode = genzaiVersionCode
        versionName = genzaiVersionName
    }

    signingConfigs {
        if (signingProps.isNotEmpty()) {
            create("release") {
                storeFile = File(signingProps.getProperty("storeFile"))
                storePassword = signingProps.getProperty("storePassword")
                keyAlias = signingProps.getProperty("keyAlias")
                keyPassword = signingProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
            if (signingProps.isNotEmpty()) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    // 生物识别只用系统 API（androidx.biometric 不依赖 Google Play 服务），华为/小米可用。
    implementation("androidx.biometric:biometric:1.1.0")
    // P72-S8：仅 JVM 单测用（不打进 APK）：悬浮窗几何夹取/尺寸。
    testImplementation("junit:junit:4.13.2")
}
