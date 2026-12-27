import org.jetbrains.intellij.platform.gradle.IntelliJPlatformType
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    kotlin("jvm") version "2.3.21"
    id("org.jetbrains.intellij.platform") version "2.16.0"
}

group = providers.gradleProperty("pluginGroup").get()
version = providers.gradleProperty("pluginVersion").get()

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        create(
            IntelliJPlatformType.fromCode(providers.gradleProperty("platformType").get()),
            providers.gradleProperty("platformVersion").get(),
        )
        bundledPlugin("org.jetbrains.plugins.terminal")
    }
}

kotlin {
    jvmToolchain(providers.gradleProperty("kotlinJvmTarget").get().toInt())
    compilerOptions {
        jvmTarget.set(JvmTarget.fromTarget(providers.gradleProperty("kotlinJvmTarget").get()))
    }
}

intellijPlatform {
    buildSearchableOptions = false
    pluginConfiguration {
        id = "dev.pi.jetbrains-diff"
        name = "pi Diff Review"
        version = project.version.toString()
        vendor {
            name = "pi"
        }
        ideaVersion {
            sinceBuild = providers.gradleProperty("pluginSinceBuild")
            untilBuild = provider { null }
        }
    }
}

// Runs the plugin in a sandboxed installed IDE, e.g.
// `./gradlew runLocalIde -PlocalIde=/Applications/Rider.app -PopenProject=/path/to/project`.
val runLocalIde by intellijPlatformTesting.runIde.registering {
    localPath = file(providers.gradleProperty("localIde").getOrElse("/Applications/IntelliJ IDEA.app"))
    task {
        providers.gradleProperty("openProject").orNull?.let { args = listOf(it) }
        jvmArgs("-Didea.trust.all.projects=true", "-Dide.show.tips.on.startup.default.value=false")
    }
}
