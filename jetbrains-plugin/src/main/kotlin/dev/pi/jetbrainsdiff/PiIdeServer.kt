package dev.pi.jetbrainsdiff

import com.google.gson.GsonBuilder
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationNamesInfo
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ModuleRootEvent
import com.intellij.openapi.roots.ModuleRootListener
import com.intellij.openapi.roots.ProjectRootManager
import com.intellij.openapi.util.Disposer
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

private val LOG = logger<PiIdeServer>()

/**
 * One project window's MCP server: a WebSocket on 127.0.0.1 at a free port, announced in `~/.pi/ide/<port>.lock`.
 * Started by [PiStartupActivity] or by the first terminal that asks for its port.
 */
@Service(Service.Level.PROJECT)
class PiIdeServer(private val project: Project) : Disposable {
    private val authToken = UUID.randomUUID().toString()
    private val connections = ConcurrentHashMap.newKeySet<McpConnection>()
    private var serverSocket: ServerSocket? = null
    private var lockFile: Path? = null

    // Deletes the lock file when the IDE exits without disposing projects, e.g. on SIGTERM.
    private val shutdownHook = Thread { lockFile?.let { runCatching { Files.deleteIfExists(it) } } }

    @Volatile
    private var disposed = false

    val reviews = DiffReviews(project)

    /**
     * The port pi connects to, or 0 before the server is up.
     */
    val port: Int
        get() = serverSocket?.localPort ?: 0

    @Synchronized
    fun start() {
        if (serverSocket != null || disposed || project.isDisposed) return
        val socket = try {
            ServerSocket(0, 50, InetAddress.getLoopbackAddress())
        } catch (e: IOException) {
            LOG.warn("pi diff review: cannot open a local port", e)
            return
        }
        serverSocket = socket
        Thread({ acceptLoop(socket) }, "pi-ide-server:${socket.localPort}").apply { isDaemon = true }.start()
        deleteStaleLockFiles()
        writeLockFile()
        try {
            Runtime.getRuntime().addShutdownHook(shutdownHook)
        } catch (_: IllegalStateException) {
        }
        project.messageBus.connect(this).subscribe(ModuleRootListener.TOPIC, object : ModuleRootListener {
            override fun rootsChanged(event: ModuleRootEvent) = writeLockFile()
        })
        LOG.info("pi diff review: listening on port ${socket.localPort} for ${project.name}")
    }

    private fun acceptLoop(server: ServerSocket) {
        while (!server.isClosed) {
            val socket = try {
                server.accept()
            } catch (_: IOException) {
                break
            }
            Thread({ serve(socket) }, "pi-ide-connection:${server.localPort}").apply { isDaemon = true }.start()
        }
    }

    private fun serve(socket: Socket) {
        val ws = try {
            socket.tcpNoDelay = true
            WebSocket.accept(socket) { headers -> headers[AUTH_HEADER] == authToken } ?: return
        } catch (e: IOException) {
            LOG.debug("pi diff review: handshake failed", e)
            socket.close()
            return
        }
        val connection = McpConnection(ws, this)
        connections.add(connection)
        try {
            connection.run()
        } finally {
            connections.remove(connection)
        }
    }

    /**
     * Lock files left by IDE processes that are gone.
     */
    private fun deleteStaleLockFiles() {
        try {
            Files.newDirectoryStream(LOCK_DIR, "*.lock").use { files ->
                for (file in files) {
                    val pid = try {
                        JsonParser.parseString(Files.readString(file)).asJsonObject.get("pid")?.asLong
                    } catch (_: Exception) {
                        null
                    } ?: continue
                    if (ProcessHandle.of(pid).isEmpty) Files.deleteIfExists(file)
                }
            }
        } catch (_: IOException) {
        }
    }

    @Synchronized
    private fun writeLockFile() {
        val port = port
        if (port == 0 || disposed) return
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
            LOG.debug("pi diff review: cannot list content roots", e)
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
        val json = JsonObject().apply {
            add("workspaceFolders", GSON.toJsonTree(withRealPaths))
            addProperty("pid", ProcessHandle.current().pid())
            addProperty("ideName", ApplicationNamesInfo.getInstance().fullProductName)
            addProperty("transport", "ws")
            addProperty("authToken", authToken)
        }
        try {
            Files.createDirectories(LOCK_DIR)
            val target = LOCK_DIR.resolve("$port.lock")
            val tmp = LOCK_DIR.resolve("$port.lock.tmp")
            Files.writeString(tmp, GSON.toJson(json))
            try {
                Files.setPosixFilePermissions(tmp, PosixFilePermissions.fromString("rw-------"))
            } catch (_: UnsupportedOperationException) {
            }
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
            lockFile = target
        } catch (e: IOException) {
            LOG.warn("pi diff review: cannot write lock file", e)
        }
    }

    override fun dispose() {
        synchronized(this) {
            disposed = true
            try {
                serverSocket?.close()
            } catch (_: IOException) {
            }
            lockFile?.let {
                try {
                    Files.deleteIfExists(it)
                } catch (_: IOException) {
                }
            }
            lockFile = null
            try {
                Runtime.getRuntime().removeShutdownHook(shutdownHook)
            } catch (_: IllegalStateException) {
            }
        }
        connections.forEach { it.close() }
    }

    companion object {
        const val AUTH_HEADER = "x-pi-ide-authorization"
        val LOCK_DIR: Path = Path.of(System.getProperty("user.home"), ".pi", "ide")
        val GSON = GsonBuilder().disableHtmlEscaping().create()!!

        fun getInstance(project: Project): PiIdeServer = project.getService(PiIdeServer::class.java)
    }

    init {
        Disposer.register(this, reviews)
    }
}
