package com.timconkling.pitim

import com.google.gson.GsonBuilder
import com.google.gson.JsonObject
import com.intellij.ide.plugins.PluginManagerCore
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.extensions.PluginId
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ModuleRootEvent
import com.intellij.openapi.roots.ModuleRootListener
import com.intellij.openapi.roots.ProjectRootManager
import com.intellij.openapi.util.Disposer
import java.io.IOException
import java.nio.file.Path

private val LOG = logger<IdeServer>()

/**
 * One project window's servers: one [Endpoint] per [Flavor], sharing the window's diffs and selection. Started by
 * [PiStartupActivity] or by the first terminal that asks for a port.
 */
@Service(Service.Level.PROJECT)
class IdeServer(val project: Project) : Disposable {
    private val endpoints = HashMap<Flavor, Endpoint>()

    // Held for all of `start`. `dispose` must not take it.
    private val startLock = Any()

    @Volatile
    private var started = false

    @Volatile
    private var disposed = false

    val reviews = DiffReviews(project)
    val selection = SelectionNotifier(this)

    init {
        Disposer.register(this, reviews)
        Disposer.register(this, selection)
    }

    fun port(flavor: Flavor): Int = synchronized(this) { endpoints[flavor]?.port ?: 0 }

    fun endpoint(flavor: Flavor): Endpoint? = synchronized(this) { endpoints[flavor] }

    /**
     * Opens the servers and writes their lock files. Returns once the lock files exist, even if another thread started
     * the servers.
     */
    fun start(): Unit = synchronized(startLock) {
        synchronized(this) {
            if (started || disposed || project.isDisposed) return
            started = true
            for (flavor in Flavor.entries) {
                if (flavor == Flavor.CLAUDE && claudePluginEnabled()) {
                    LOG.warn("ide server: the Claude Code plugin is enabled, so it serves Claude Code for ${project.name}")
                    notifyClaudePluginEnabled()
                    continue
                }
                try {
                    endpoints[flavor] = Endpoint(flavor, this)
                } catch (e: IOException) {
                    LOG.warn("ide server: cannot open a local port for ${flavor.label}", e)
                }
            }
            project.messageBus.connect(this).subscribe(ModuleRootListener.TOPIC, object : ModuleRootListener {
                override fun rootsChanged(event: ModuleRootEvent) = writeLockFiles()
            })
            selection.start()
            LOG.info("ide server: ${endpoints.entries.joinToString { "${it.key.label} on port ${it.value.port}" }} for ${project.name}")
        }
        // Waits for a read action. `dispose` runs in a write action and synchronizes on `this`, so holding that lock
        // here would deadlock.
        writeLockFiles()
    }

    /**
     * Sends a notification to every Claude Code client of this window.
     */
    fun notifyClaude(method: String, params: JsonObject) {
        endpoint(Flavor.CLAUDE)?.broadcast(method, params)
    }

    private fun writeLockFiles() {
        val folders = LinkedHashSet<String>()
        project.basePath?.let { folders.add(it) }
        try {
            runReadActionBlocking {
                if (!project.isDisposed) {
                    ProjectRootManager.getInstance(project).contentRoots
                        .filter { it.isInLocalFileSystem }
                        .forEach { folders.add(it.path) }
                }
            }
        } catch (e: Exception) {
            LOG.debug("ide server: cannot list content roots", e)
        }
        // Also each folder's real path, so a file reached through a symlink (macOS /tmp) still matches.
        val withRealPaths = folders.flatMap { folder ->
            val real = try {
                Path.of(folder).toRealPath().toString()
            } catch (_: Exception) {
                folder
            }
            listOf(folder, real)
        }.distinct()
        synchronized(this) { endpoints.values.toList() }.forEach { it.writeLockFile(withRealPaths) }
    }

    private fun notifyClaudePluginEnabled() {
        if (claudeWarningShown) return
        claudeWarningShown = true
        NotificationGroupManager.getInstance().getNotificationGroup("PiTim Diff Review")
            .createNotification(
                "Claude Code [Beta] plugin is enabled",
                "Disable it in Settings | Plugins and restart, so that PiTim Diff Review serves Claude Code.",
                NotificationType.WARNING,
            )
            .notify(project)
    }

    override fun dispose() {
        val all = synchronized(this) {
            disposed = true
            endpoints.values.toList().also { endpoints.clear() }
        }
        all.forEach { it.close() }
    }

    companion object {
        val GSON = GsonBuilder().disableHtmlEscaping().create()!!
        private val CLAUDE_PLUGIN_ID = PluginId.getId("com.anthropic.code.plugin")

        @Volatile
        private var claudeWarningShown = false

        fun claudePluginEnabled(): Boolean {
            val plugin = PluginManagerCore.getPlugin(CLAUDE_PLUGIN_ID) ?: return false
            return !PluginManagerCore.isDisabled(plugin.pluginId)
        }

        fun getInstance(project: Project): IdeServer = project.getService(IdeServer::class.java)
    }
}
