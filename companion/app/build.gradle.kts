plugins {
    id("com.android.application")
    // Plugin adicionado explicitamente e plugin obsoleto do kotlin.android removido
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "com.lucasdeeiroz.robotrunner"
    compileSdk = 37
    buildToolsVersion = "37.0.0"

    defaultConfig {
        applicationId = "com.lucasdeeiroz.robotrunner"
        minSdk = 24
        targetSdk = 37
        versionCode = 3030171
        versionName = "3.3.1-stable1"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        vectorDrawables {
            useSupportLibrary = true
        }
    }

    // Stable release signing (CI): enabled only when the keystore env vars are provided.
    // Without them, release builds fall back to the debug key (local builds keep working).
    val releaseKeystorePath: String? = System.getenv("COMPANION_KEYSTORE_PATH")?.takeIf { it.isNotBlank() }

    signingConfigs {
        if (releaseKeystorePath != null) {
            create("release") {
                storeFile = file(releaseKeystorePath)
                storePassword = System.getenv("COMPANION_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("COMPANION_KEY_ALIAS")
                keyPassword = System.getenv("COMPANION_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            if (releaseKeystorePath != null) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }
    
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    
    buildFeatures {
        compose = true
    }
    
    // O bloco composeOptions { kotlinCompilerExtensionVersion = ... } foi removido.
    // A partir do Kotlin 2.0, o org.jetbrains.kotlin.plugin.compose gerencia isso automaticamente.

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.concurrent:concurrent-futures-ktx:1.3.0")
    implementation("androidx.core:core-ktx:1.19.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.11.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.11.0")
    implementation("androidx.profileinstaller:profileinstaller:1.4.1")
    
    // Compose BOM
    implementation(platform("androidx.compose:compose-bom:2026.09.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    
    // Image Loading
    implementation("io.coil-kt:coil-compose:2.7.0")
    implementation("io.coil-kt:coil-svg:2.7.0")
    
    // Material Icons
    implementation("androidx.compose.material:material-icons-core")
    implementation("androidx.compose.material:material-icons-extended")
    
    // Material 3 Expressive
    implementation("androidx.compose.material3:material3:1.5.0-rc01")
    implementation("com.google.android.material:material:1.14.0")
    
    // Jetpack Navigation com Compose (Necessário para a Navegação Preditiva / Predictive Back)
    implementation("androidx.navigation:navigation-compose:2.10.2")

    // NanoHTTPd (Core Maven Central)
    implementation("org.nanohttpd:nanohttpd:2.3.1")
    implementation("com.google.code.gson:gson:2.15.0")
    
    // CameraX for Scanner Mode
    val camerax_version = "1.6.2"
    implementation("androidx.camera:camera-core:$camerax_version")
    implementation("androidx.camera:camera-camera2:$camerax_version")
    implementation("androidx.camera:camera-lifecycle:$camerax_version")
    implementation("androidx.camera:camera-view:$camerax_version")

    // ML Kit Barcode Scanning
    implementation("com.google.mlkit:barcode-scanning:17.3.0")

    // Debug memory leak detection & unit testing
    debugImplementation("com.squareup.leakcanary:leakcanary-android:2.14")
    testImplementation("junit:junit:4.13.2")
}

val verifyProductionSigning = tasks.register("verifyProductionSigning") {
    doLast {
        val ksPath = System.getenv("COMPANION_KEYSTORE_PATH")
        val ksPass = System.getenv("COMPANION_KEYSTORE_PASSWORD")
        val alias = System.getenv("COMPANION_KEY_ALIAS")
        val keyPass = System.getenv("COMPANION_KEY_PASSWORD")
        if (ksPath.isNullOrBlank() || ksPass.isNullOrBlank() || alias.isNullOrBlank() || keyPass.isNullOrBlank()) {
            throw GradleException(
                "Release builds require COMPANION_KEYSTORE_PATH, COMPANION_KEYSTORE_PASSWORD, " +
                    "COMPANION_KEY_ALIAS, and COMPANION_KEY_PASSWORD."
            )
        }
    }
}

tasks.configureEach {
    if (name == "packageRelease" || name == "signReleaseBundle") {
        dependsOn(verifyProductionSigning)
    }
}