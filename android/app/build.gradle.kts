plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Keep the phone client's own version aligned with the desktop Loom release it ships.
val desktopPackage = rootProject.file("../desktop-react/package.json")
val desktopVersion = desktopPackage.readText().let { text ->
    Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(text)?.groupValues?.get(1)
} ?: "0.1.196"

// Every build is newer than the last, with or without a version bump: the desktop's version does not move when only the
// phone changes, and Android installs an update only over a lower number. Minutes since September 2020.
val buildCode = System.getenv("LOOM_ANDROID_VERSION_CODE")?.toIntOrNull()
    ?: ((System.currentTimeMillis() / 1000 - 1_600_000_000L) / 60).toInt()
// The Android shell this is, as git names that folder: a page built beside the same shell can be swapped in (Hot.kt).
val buildShell = System.getenv("LOOM_ANDROID_SHELL") ?: "local"
val buildSource = System.getenv("LOOM_ANDROID_SOURCE_SHA")?.take(12) ?: "local"
// The key every installed phone was signed with. Elsewhere than on the machine that owns it (CI), it comes from here.
val sharedKeystore = System.getenv("LOOM_ANDROID_KEYSTORE")?.takeIf { it.isNotBlank() }

android {
    namespace = "com.smirel.loom"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.smirel.loom"
        minSdk = 29
        targetSdk = 36
        versionCode = buildCode
        versionName = desktopVersion
    }

    signingConfigs {
        getByName("debug") {
            if (sharedKeystore != null) {
                storeFile = file(sharedKeystore)
                storePassword = "android"
                keyAlias = "androiddebugkey"
                keyPassword = "android"
            }
        }
    }

    buildFeatures { buildConfig = true }

    buildTypes {
        all {
            buildConfigField("String", "ACCOUNT_URL", "\"https://account.smirel.com/v1\"")
            buildConfigField("String", "RELAY_URL", "\"wss://loom.smirel.com/api/ws/client\"")
            buildConfigField("boolean", "QA", "false")
            buildConfigField("String", "UPDATE_URL", "\"https://loom.smirel.com/api/mobile/update\"")
            buildConfigField("String", "SOURCE_SHA", "\"$buildSource\"")
            buildConfigField("String", "SHELL", "\"$buildShell\"")
        }
        // What phones are sent: not debuggable, and signed like the builds already installed so it goes over them.
        getByName("release") { signingConfig = signingConfigs.getByName("debug") }
        // Runs the real app against android/qa/stack.py on the host; see android/qa/README.md.
        create("qa") {
            initWith(getByName("debug"))
            applicationIdSuffix = ".qa"
            buildConfigField("String", "ACCOUNT_URL", "\"http://10.0.2.2:18787/v1\"")
            buildConfigField("String", "RELAY_URL", "\"ws://10.0.2.2:18790/api/ws/client\"")
            buildConfigField("boolean", "QA", "true")
            buildConfigField("String", "UPDATE_URL", "\"http://10.0.2.2:18790/api/mobile/update\"")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/web"))
}

// The page is the desktop-react mobile entry: `npm run build:mobile` first.
// Sync, not Copy: bundles from earlier builds must not pile up in the APK.
val copyWeb by tasks.registering(Sync::class) {
    val page = rootProject.file("../desktop-react/dist-mobile")
    doFirst { check(page.resolve("mobile.html").exists()) { "Run npm run build:mobile in desktop-react first." } }
    // Stickers are gitignored and prepared by build:mobile; a bundle built without them shows blank stickers.
    doFirst { check((page.resolve("chat-stickers").listFiles { f -> f.name.endsWith(".webp") }?.size ?: 0) > 0) { "dist-mobile has no chat stickers: run npm run build:mobile in desktop-react." } }
    from(page)
    into(layout.buildDirectory.dir("generated/web/web"))
}
tasks.named("preBuild") { dependsOn(copyWeb) }

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.biometric:biometric:1.1.0")
    implementation("androidx.webkit:webkit:1.13.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Decodes on the device; needs no Google Play services, which this phone lacks.
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
}
