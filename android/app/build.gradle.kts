import com.mikepenz.aboutlibraries.plugin.StrictMode
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.about.libraries)
}

/** Release signing from the environment (CI) or else keystore.properties. Without either, the release APK is unsigned. */
val releaseSigning: Map<String, String>? = run {
    val variables = mapOf(
        "storeFile" to "KEEP_KEYSTORE_FILE",
        "storePassword" to "KEEP_KEYSTORE_PASSWORD",
        "keyAlias" to "KEEP_KEY_ALIAS",
        "keyPassword" to "KEEP_KEY_PASSWORD",
    )
    val environment = variables.mapValues { (_, name) -> providers.environmentVariable(name).orNull.orEmpty() }
    if (environment.values.any(String::isNotEmpty)) {
        val missing = environment.filterValues(String::isEmpty).keys.map(variables::getValue)
        if (missing.isNotEmpty()) throw GradleException("Release signing is incomplete; also set ${missing.joinToString()}.")
        return@run environment
    }
    val file = rootProject.file("keystore.properties")
    if (!file.exists()) return@run null
    val properties = Properties().apply { file.inputStream().use(::load) }
    val local = variables.keys.associateWith { properties.getProperty(it).orEmpty() }
    val missing = local.filterValues(String::isEmpty).keys
    if (missing.isNotEmpty()) throw GradleException("keystore.properties is incomplete; also set ${missing.joinToString()}.")
    local
}

android {
    namespace = "io.github.isac322.keep"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }
    ndkVersion = "30.0.16248370"

    defaultConfig {
        applicationId = "io.github.isac322.keep"
        minSdk = 29
        targetSdk = 37
        versionCode = 10
        versionName = "0.10.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        ndk { abiFilters += "arm64-v8a" }
    }

    signingConfigs {
        releaseSigning?.let { signing ->
            create("release") {
                storeFile = rootProject.file(signing.getValue("storeFile"))
                storePassword = signing.getValue("storePassword")
                keyAlias = signing.getValue("keyAlias")
                keyPassword = signing.getValue("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Never the debug key: whoever holds it could replace the app.
            signingConfig = signingConfigs.findByName("release")
        }
    }

    sourceSets {
        getByName("main") {
            kotlin.directories += "src/generated/kotlin"
            // Icons shared with the desktop mods.
            assets.directories += rootProject.file("../src/icons").path
            // License notices of the Rust crates.
            assets.directories += "src/generated/assets"
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        jniLibs { useLegacyPackaging = false }
    }

    // Robolectric tests render the app with its real resources.
    testOptions { unitTests { isIncludeAndroidResources = true } }
}

kotlin {
    jvmToolchain(21)
}

val buildCore by tasks.registering(Exec::class) {
    description = "Builds the Rust core (.so) and its Kotlin bindings."
    val core = rootProject.file("core")
    inputs.dir(core.resolve("src"))
    inputs.files(listOf("Cargo.toml", "Cargo.lock", "uniffi.toml", "about.toml", "about.hbs").map(core::resolve))
    inputs.file(rootProject.file("../protocol/agents.json"))
    inputs.file(rootProject.file("scripts/build-core.sh"))
    outputs.dir(file("src/main/jniLibs"))
    outputs.dir(file("src/generated"))
    commandLine(rootProject.file("scripts/build-core.sh").absolutePath)
}

tasks.named("preBuild") {
    if (!providers.gradleProperty("keep.skipCore").isPresent) dependsOn(buildCore)
}

// Unit tests run the app over the real core, built for this computer.
val buildHostCore by tasks.registering(Exec::class) {
    description = "Builds the Rust core for the JVM that runs the unit tests."
    // Cargo knows best whether anything changed. After buildCore, because both use one target directory.
    mustRunAfter(buildCore)
    commandLine(
        "cargo", "build", "--locked", "--quiet", "--lib",
        "--manifest-path", rootProject.file("core/Cargo.toml").path, "--target-dir", rootProject.file("core/target").path,
    )
}

tasks.withType<Test>().configureEach {
    dependsOn(buildHostCore)
    systemProperty("jna.library.path", rootProject.file("core/target/debug").path)
    // The core's bindings free objects through Android's SystemCleaner, which Robolectric takes from the JDK.
    jvmArgs("--add-exports=java.base/jdk.internal.ref=ALL-UNNAMED")
    // Tests also read some of these directly.
    inputs.files(
        rootProject.file("../protocol/agents.json"),
        rootProject.file("core/Cargo.lock"),
        fileTree(rootProject.file("core/src")),
        fileTree("src/main") { include("**/*.kt", "**/*.xml") },
    ).withPathSensitivity(PathSensitivity.RELATIVE)
}

// Lists the Gradle libraries and their licenses in R.raw.aboutlibraries, for Settings > About.
aboutLibraries {
    offlineMode = true // The license text comes from aboutlibraries/, not from the network.
    collect { configPath = file("aboutlibraries") }
    license {
        // A library under another license fails the build until its text is added too.
        strictMode = StrictMode.FAIL
        allowedLicenses.add("Apache-2.0")
        // JNA offers this or Apache-2.0; Keep uses it under Apache-2.0.
        allowedLicensesMap = mapOf("LGPL-2.1-or-later" to listOf("net.java.dev.jna"))
    }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.compose.material3)
    implementation(libs.compose.material.icons)
    implementation(libs.activity.compose)
    implementation(libs.biometric)
    implementation(libs.fragment.ktx)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.lifecycle.viewmodel.compose)
    implementation(libs.lifecycle.process)
    implementation(libs.navigation.compose)
    implementation(libs.core.ktx)
    implementation(libs.coroutines.android)
    implementation(libs.serialization.json)
    implementation(libs.coil.compose)
    implementation(libs.coil.svg)
    implementation("${libs.jna.get().module}:${libs.jna.get().version}@aar")
    debugImplementation(libs.compose.ui.tooling)
    debugImplementation(libs.compose.ui.test.manifest)

    testImplementation(libs.junit)
    testImplementation(libs.jna) // The Android archive has no native code for this computer.
    testImplementation(libs.robolectric)
    testImplementation(libs.test.ext.junit)
    testImplementation(platform(libs.compose.bom))
    testImplementation(libs.compose.ui.test.junit4)
    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.compose.ui.test.junit4)
    androidTestImplementation(libs.test.runner)
    androidTestImplementation(libs.test.ext.junit)
    androidTestImplementation(libs.uiautomator)
}
