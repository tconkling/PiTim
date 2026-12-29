import org.jetbrains.intellij.platform.gradle.IntelliJPlatformType
import org.jetbrains.intellij.platform.gradle.TestFrameworkType
import org.jetbrains.intellij.platform.gradle.tasks.VerifyPluginTask.FailureLevel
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
        pluginVerifier()
        testFramework(TestFrameworkType.Platform)
        testFramework(TestFrameworkType.JUnit5)
    }
    testImplementation(kotlin("test"))
    testImplementation("org.junit.jupiter:junit-jupiter:5.12.1")
    // JetBrains' JUnit 5 session listener loads `junit.framework.TestCase`.
    testImplementation("junit:junit:4.13.2")
}

tasks.test {
    useJUnitPlatform()
    // Lock files go to `~/.pi/ide` and `~/.claude/ide`. In the real home directory, pi and Claude Code
    // sessions on this machine would connect to the test's servers.
    systemProperty("user.home", layout.buildDirectory.dir("test-home").get().asFile.path)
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
        id = "com.timconkling.pitim"
        name = "PiTim Diff Review"
        version = project.version.toString()
        vendor {
            name = "Tim Conkling"
        }
        ideaVersion {
            sinceBuild = providers.gradleProperty("pluginSinceBuild")
            untilBuild = provider { null }
        }
    }
    // Checks the plugin against the IDE it compiles against and the installed IDEs in `verifyIdes`, e.g.
    // `./gradlew verifyPlugin -PverifyIdes=/Applications/Rider.app,/Applications/WebStorm.app`.
    pluginVerification {
        failureLevel = listOf(FailureLevel.COMPATIBILITY_PROBLEMS)
        ides {
            current()
            providers.gradleProperty("verifyIdes").orNull?.split(",")?.forEach { local(file(it)) }
        }
    }
}

// Writes `updatePlugins.xml`, the file an IDE reads to find the plugin's latest version and its zip.
// Both files belong in the GitHub release for the tag `plugin-v<version>`.
val generateUpdatePluginsXml by tasks.registering {
    dependsOn(tasks.buildPlugin)
    val plugin = intellijPlatform.pluginConfiguration
    val zipName = tasks.buildPlugin.flatMap { it.archiveFileName }
    val xml = provider {
        val version = plugin.version.get()
        """
        <?xml version="1.0" encoding="UTF-8"?>
        <plugins>
            <plugin id="${plugin.id.get()}" version="$version"
                    url="https://github.com/tconkling/PiTim/releases/download/plugin-v$version/${zipName.get()}">
                <name>${plugin.name.get()}</name>
                <idea-version since-build="${plugin.ideaVersion.sinceBuild.get()}"/>
            </plugin>
        </plugins>
        """.trimIndent() + "\n"
    }
    val xmlFile = layout.buildDirectory.file("distributions/updatePlugins.xml")
    inputs.property("xml", xml)
    outputs.file(xmlFile)
    doLast { xmlFile.get().asFile.writeText(xml.get()) }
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
