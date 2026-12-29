package com.timconkling.pitim

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.application.ApplicationNamesInfo
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.util.SystemInfo
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap

private val LOG = logger<Endpoint>()

/**
 * One flavor's server for one project window: a WebSocket on 127.0.0.1 at a free port, announced in
 * `<lockDir>/<port>.lock` for as long as it runs.
 */
class Endpoint(val flavor: Flavor, private val server: IdeServer) {
    private val authToken = Base64.getUrlEncoder().withoutPadding()
        .encodeToString(ByteArray(48).also { SecureRandom().nextBytes(it) })
    private val socket: ServerSocket = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
    private val connections = ConcurrentHashMap.newKeySet<McpConnection>()

    @Volatile
    private var lockFile: Path? = null

    // Deletes the lock file when the IDE exits without disposing projects, e.g. on SIGTERM.
    private val shutdownHook = Thread { lockFile?.let { runCatching { Files.deleteIfExists(it) } } }

    val port: Int = socket.localPort

    init {
        Thread({ acceptLoop() }, "ide-server-${flavor.name.lowercase()}:$port").apply { isDaemon = true }.start()
        deleteStaleLockFiles()
        try {
            Runtime.getRuntime().addShutdownHook(shutdownHook)
        } catch (_: IllegalStateException) {
        }
    }

    /**
     * Sends a JSON-RPC notification to every client connected to this endpoint.
     */
    fun broadcast(method: String, params: JsonObject) {
        connections.forEach { it.notify(method, params) }
    }

    val hasClients: Boolean
        get() = connections.isNotEmpty()

    private fun acceptLoop() {
        while (!socket.isClosed) {
            val client = try {
                socket.accept()
            } catch (_: IOException) {
                break
            }
            Thread({ serve(client) }, "ide-connection-${flavor.name.lowercase()}:$port").apply { isDaemon = true }.start()
        }
    }

    private fun serve(client: Socket) {
        val ws = try {
            client.tcpNoDelay = true
            WebSocket.accept(client) { headers -> headers[flavor.authHeader] == authToken } ?: return
        } catch (e: IOException) {
            LOG.debug("ide server: handshake failed", e)
            client.close()
            return
        }
        val connection = McpConnection(ws, server, flavor)
        connections.add(connection)
        try {
            connection.run()
        } finally {
            connections.remove(connection)
        }
    }

    /**
     * Writes or rewrites the lock file announcing this endpoint for `folders`.
     */
    @Synchronized
    fun writeLockFile(folders: List<String>) {
        if (socket.isClosed) return
        val json = JsonObject().apply {
            add("workspaceFolders", IdeServer.GSON.toJsonTree(folders))
            addProperty("pid", ProcessHandle.current().pid())
            addProperty("ideName", ApplicationNamesInfo.getInstance().fullProductName)
            addProperty("transport", "ws")
            if (flavor == Flavor.CLAUDE) addProperty("runningInWindows", SystemInfo.isWindows)
            addProperty("authToken", authToken)
        }
        try {
            Files.createDirectories(flavor.lockDir)
            val target = flavor.lockDir.resolve("$port.lock")
            val tmp = flavor.lockDir.resolve("$port.lock.tmp")
            // Only the owner may read the file from the moment it exists, because it holds the auth token.
            Files.deleteIfExists(tmp)
            try {
                Files.createFile(tmp, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))
            } catch (_: UnsupportedOperationException) {
                // Windows has no POSIX permissions. `writeString` creates the file.
            }
            Files.writeString(tmp, IdeServer.GSON.toJson(json))
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
            lockFile = target
        } catch (e: IOException) {
            LOG.warn("ide server: cannot write lock file for ${flavor.label}", e)
        }
    }

    /**
     * Lock files left by IDE processes that are gone.
     */
    private fun deleteStaleLockFiles() {
        try {
            Files.newDirectoryStream(flavor.lockDir, "*.lock").use { files ->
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

    fun close() {
        synchronized(this) {
            try {
                socket.close()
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
}
