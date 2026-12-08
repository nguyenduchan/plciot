import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// chưa có google-services.json: vẫn build được để thử chuông trên máy, nhưng không nhận tin đẩy
if (file("google-services.json").exists()) apply(plugin = "com.google.gms.google-services")

// khoá ký bản phát hành nằm NGOÀI repo: tệp properties gồm storeFile, storePassword, keyAlias, keyPassword
val signing = file(System.getenv("PLCIOT_ANDROID_SIGNING") ?: "${System.getProperty("user.home")}/.plciot/android-signing.properties")

android {
    namespace = "net.dieukhientudong.plc"
    compileSdk = 35
    defaultConfig {
        applicationId = "net.dieukhientudong.plc"
        minSdk = 26
        targetSdk = 35
        versionCode = 10
        versionName = "0.5.0"
    }
    if (signing.exists()) {
        val p = Properties().apply { signing.inputStream().use { load(it) } }
        signingConfigs.create("release") {
            storeFile = file(p.getProperty("storeFile"))
            storePassword = p.getProperty("storePassword")
            keyAlias = p.getProperty("keyAlias")
            keyPassword = p.getProperty("keyPassword")
        }
        buildTypes.getByName("release") { signingConfig = signingConfigs.getByName("release") }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation(platform("com.google.firebase:firebase-bom:33.7.0"))
    implementation("com.google.firebase:firebase-messaging")
    // mở webapp bằng Chrome (Trusted Web Activity): giao diện đổi theo server, không cần phát hành lại app
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.5.0")
}
