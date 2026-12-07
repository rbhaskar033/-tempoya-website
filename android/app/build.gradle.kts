plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "com.tempoya.app"
    compileSdk {
        version = release(37)
    }

    defaultConfig {
        applicationId = "com.tempoya.app"
        minSdk = 24
        targetSdk = 37
        versionCode = 3
        versionName = "1.2.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        val firebaseAndroidAppId = providers.gradleProperty("TEMPOYA_FIREBASE_ANDROID_APP_ID").orElse("MISSING_ANDROID_FIREBASE_APP_ID").get()
        buildConfigField("String", "FIREBASE_ANDROID_APP_ID", "\"$firebaseAndroidAppId\"")
    }

    val releaseStoreFile = providers.gradleProperty("TEMPOYA_RELEASE_STORE_FILE").orNull
    val releaseStorePassword = providers.gradleProperty("TEMPOYA_RELEASE_STORE_PASSWORD").orNull
    val releaseKeyAlias = providers.gradleProperty("TEMPOYA_RELEASE_KEY_ALIAS").orNull
    val releaseKeyPassword = providers.gradleProperty("TEMPOYA_RELEASE_KEY_PASSWORD").orNull
    val signRelease = providers.gradleProperty("TEMPOYA_SIGN_RELEASE").orNull == "true"

    signingConfigs {
        if (signRelease) {
            check(!releaseStoreFile.isNullOrBlank()) { "Missing TEMPOYA_RELEASE_STORE_FILE" }
            check(!releaseStorePassword.isNullOrBlank()) { "Missing TEMPOYA_RELEASE_STORE_PASSWORD" }
            check(!releaseKeyAlias.isNullOrBlank()) { "Missing TEMPOYA_RELEASE_KEY_ALIAS" }
            check(!releaseKeyPassword.isNullOrBlank()) { "Missing TEMPOYA_RELEASE_KEY_PASSWORD" }
            create("release") {
                storeFile = file(releaseStoreFile!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            if (signRelease) {
                signingConfig = signingConfigs.getByName("release")
            }
            optimization {
                enable = true
                packageScope = setOf("androidx.**", "kotlin.**", "kotlinx.**")
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.activity.compose)
    // Keep FragmentActivity compatible with Activity Result APIs used by AndroidX Activity.
    implementation("androidx.fragment:fragment-ktx:1.8.9")
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(platform("com.google.firebase:firebase-bom:34.0.0"))
    implementation("com.google.firebase:firebase-auth")
    implementation("com.google.firebase:firebase-firestore")
    implementation("com.google.firebase:firebase-functions")
    implementation("com.google.firebase:firebase-appcheck-playintegrity")
    implementation("com.google.android.gms:play-services-location:21.3.0")
    testImplementation(libs.junit)
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(libs.androidx.junit)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
    debugImplementation(libs.androidx.compose.ui.tooling)
}