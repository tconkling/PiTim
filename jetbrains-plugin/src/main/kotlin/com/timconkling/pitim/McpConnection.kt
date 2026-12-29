package com.timconkling.pitim

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive
import com.intellij.openapi.diagnostic.logger
import com.intellij.util.concurrency.AppExecutorUtil
import java.io.IOException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

private val LOG = logger<McpConnection>()

/**
 * MCP over one WebSocket: JSON-RPC requests from pi or Claude Code, answered with the tools of [Tools].
 *
 * While a diff waits, the server pings the client and drops a client that stops answering; its diffs then close.
 */
class McpConnection(private val ws: WebSocket, private val server: IdeServer, private val flavor: Flavor) {
    private val waitingDiffs = AtomicInteger()
    private val nextPingId = AtomicInteger(1)
    private val ownedDiffs = HashSet<Review>()
    private var pingTask: ScheduledFuture<*>? = null

    // A write blocks while the client isn't reading, e.g. when it's suspended. On the UI thread that would freeze the IDE.
    private val sendQueue = AppExecutorUtil.createBoundedApplicationPoolExecutor("ide-connection-send", 1)

    @Volatile
    private var lastHeardNanos = System.nanoTime()

    fun run() {
        try {
            while (true) {
                val text = ws.receive() ?: break
                lastHeardNanos = System.nanoTime()
                handle(text)
            }
        } catch (e: IOException) {
            LOG.debug("ide server: connection ended", e)
        } finally {
            close()
        }
    }

    fun close() {
        ws.close()
        synchronized(this) {
            pingTask?.cancel(false)
            pingTask = null
        }
        val reviews = synchronized(ownedDiffs) { ownedDiffs.toList().also { ownedDiffs.clear() } }
        reviews.forEach { server.reviews.abandon(it) }
    }

    fun notify(method: String, params: JsonObject) {
        send(JsonObject().apply {
            addProperty("jsonrpc", "2.0")
            addProperty("method", method)
            add("params", params)
        })
    }

    private fun handle(text: String) {
        val message = try {
            JsonParser.parseString(text).asJsonObject
        } catch (e: Exception) {
            send(errorResponse(JsonNull.INSTANCE, -32700, "Parse error"))
            return
        }
        val method = message.get("method")?.takeIf { it.isJsonPrimitive }?.asString ?: return // a response to our ping
        val params = message.get("params")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()
        val id = message.get("id")
        if (id == null) {
            handleNotification(method, params)
            return
        }
        when (method) {
            "initialize" -> send(result(id, initializeResult(params)))
            "ping" -> send(result(id, JsonObject()))
            "tools/list" -> send(result(id, JsonObject().apply { add("tools", Tools.definitions(flavor)) }))
            "tools/call" -> callTool(id, params)
            else -> send(errorResponse(id, -32601, "Method not found: $method"))
        }
    }

    private fun handleNotification(method: String, params: JsonObject) {
        when (method) {
            "notifications/initialized" -> if (flavor == Flavor.CLAUDE) server.selection.sendNow()
            // Claude Code reports its process id; the Claude Code plugin uses it to find Claude's terminal.
            "ide_connected" -> LOG.info("ide server: Claude Code connected (pid ${params.get("pid")})")
        }
    }

    private fun initializeResult(params: JsonObject): JsonObject = JsonObject().apply {
        addProperty("protocolVersion", params.get("protocolVersion")?.asString ?: "2024-11-05")
        add("capabilities", JsonObject().apply { add("tools", JsonObject().apply { addProperty("listChanged", true) }) })
        add("serverInfo", JsonObject().apply {
            addProperty("name", flavor.serverName)
            addProperty("version", flavor.serverVersion)
        })
    }

    private fun callTool(id: JsonElement, params: JsonObject) {
        val name = params.get("name")?.asString
        val args = params.get("arguments")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()
        if (name == "openDiff") {
            openDiff(id, args)
            return
        }
        if (name == null || !Tools.has(flavor, name)) {
            send(errorResponse(id, -32602, "Unknown tool: $name"))
            return
        }
        Tools.call(server, flavor, name, args).whenComplete { payload, error ->
            if (error != null) LOG.warn("ide server: $name failed", error)
            send(result(id, payload ?: toolResult(true, "Error: ${error?.message ?: "failed"}")))
        }
    }

    private fun openDiff(id: JsonElement, args: JsonObject) {
        val oldPath = Tools.str(args, "old_file_path")
        val newPath = Tools.str(args, "new_file_path") ?: oldPath
        val contents = Tools.str(args, "new_file_contents")
        val tabName = Tools.str(args, "tab_name") ?: newPath?.substringAfterLast('/')
        if (newPath == null || contents == null || tabName == null) {
            send(result(id, toolResult(true, "openDiff needs new_file_path, new_file_contents and tab_name")))
            return
        }
        diffStarted()
        val review = server.reviews.open(Tools.toPath(oldPath ?: newPath), Tools.toPath(newPath), contents, tabName)
        synchronized(ownedDiffs) { ownedDiffs.add(review) }
        review.verdict.whenComplete { texts, error ->
            synchronized(ownedDiffs) { ownedDiffs.remove(review) }
            diffEnded()
            val payload = if (error != null) {
                toolResult(true, "Error opening diff: ${error.message ?: error.javaClass.simpleName}")
            } else {
                toolResult(false, *texts.toTypedArray())
            }
            send(result(id, payload))
        }
    }

    private fun diffStarted() {
        if (waitingDiffs.incrementAndGet() != 1) return
        synchronized(this) {
            if (pingTask != null || ws.isClosed) return
            lastHeardNanos = System.nanoTime()
            pingTask = AppExecutorUtil.getAppScheduledExecutorService()
                .scheduleWithFixedDelay(::pingClient, PING_INTERVAL_S, PING_INTERVAL_S, TimeUnit.SECONDS)
        }
    }

    private fun diffEnded() {
        if (waitingDiffs.decrementAndGet() != 0) return
        synchronized(this) {
            pingTask?.cancel(false)
            pingTask = null
        }
    }

    private fun pingClient() {
        if (System.nanoTime() - lastHeardNanos > TimeUnit.SECONDS.toNanos(PING_TIMEOUT_S)) {
            LOG.info("ide server: client stopped answering pings; closing its diffs")
            close()
            return
        }
        send(JsonObject().apply {
            addProperty("jsonrpc", "2.0")
            addProperty("id", "ping-${nextPingId.getAndIncrement()}")
            addProperty("method", "ping")
        })
    }

    /**
     * Queues `message` to be written on a background thread, after the messages queued before it.
     */
    private fun send(message: JsonObject) {
        sendQueue.execute {
            if (!ws.isClosed) {
                try {
                    ws.send(IdeServer.GSON.toJson(message))
                } catch (e: IOException) {
                    LOG.debug("ide server: send failed", e)
                    close()
                }
            }
        }
    }

    companion object {
        private const val PING_INTERVAL_S = 10L
        private const val PING_TIMEOUT_S = 35L
        val PLUGIN_VERSION: String =
            McpConnection::class.java.`package`?.implementationVersion ?: "0.2.0"

        private fun result(id: JsonElement, result: JsonObject) = JsonObject().apply {
            addProperty("jsonrpc", "2.0")
            add("id", id)
            add("result", result)
        }

        private fun errorResponse(id: JsonElement, code: Int, message: String) = JsonObject().apply {
            addProperty("jsonrpc", "2.0")
            add("id", id)
            add("error", JsonObject().apply {
                addProperty("code", code)
                addProperty("message", message)
            })
        }

        fun toolResult(isError: Boolean, vararg texts: String) = JsonObject().apply {
            add("content", JsonArray().apply {
                texts.forEach { text ->
                    add(JsonObject().apply {
                        addProperty("type", "text")
                        addProperty("text", text)
                    })
                }
            })
            if (isError) addProperty("isError", true)
        }

        fun stringArray(values: List<String>) = JsonArray().apply { values.forEach { add(JsonPrimitive(it)) } }
    }
}
