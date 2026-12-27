package dev.pi.jetbrainsdiff

import com.google.gson.JsonArray
import com.google.gson.JsonElement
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
 * MCP over one WebSocket: JSON-RPC requests from pi, answered with the tools `openDiff` and `close_tab`.
 *
 * While a diff waits, the server pings the client and drops a client that stops answering; its diffs then close.
 */
class McpConnection(private val ws: WebSocket, private val server: PiIdeServer) {
    private val waitingDiffs = AtomicInteger()
    private val nextPingId = AtomicInteger(1)
    private val ownedDiffs = HashSet<Review>()
    private var pingTask: ScheduledFuture<*>? = null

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
            LOG.debug("pi diff review: connection ended", e)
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

    private fun handle(text: String) {
        val message = try {
            JsonParser.parseString(text).asJsonObject
        } catch (e: Exception) {
            send(errorResponse(JsonNullId, -32700, "Parse error"))
            return
        }
        val method = message.get("method")?.takeIf { it.isJsonPrimitive }?.asString ?: return // a response to our ping
        val id = message.get("id") ?: return // a notification
        val params = message.get("params")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()
        when (method) {
            "initialize" -> send(result(id, initializeResult(params)))
            "ping" -> send(result(id, JsonObject()))
            "tools/list" -> send(result(id, JsonObject().apply { add("tools", TOOLS) }))
            "tools/call" -> callTool(id, params)
            else -> send(errorResponse(id, -32601, "Method not found: $method"))
        }
    }

    private fun initializeResult(params: JsonObject): JsonObject = JsonObject().apply {
        addProperty("protocolVersion", params.get("protocolVersion")?.asString ?: "2024-11-05")
        add("capabilities", JsonObject().apply { add("tools", JsonObject().apply { addProperty("listChanged", false) }) })
        add("serverInfo", JsonObject().apply {
            addProperty("name", "pi-jetbrains-diff")
            addProperty("version", PLUGIN_VERSION)
        })
    }

    private fun callTool(id: JsonElement, params: JsonObject) {
        val name = params.get("name")?.asString
        val args = params.get("arguments")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()
        fun str(key: String): String? = args.get(key)?.takeIf { it.isJsonPrimitive }?.asString
        when (name) {
            "openDiff" -> {
                val oldPath = str("old_file_path")
                val newPath = str("new_file_path") ?: oldPath
                val contents = str("new_file_contents")
                val tabName = str("tab_name") ?: newPath?.substringAfterLast('/')
                if (newPath == null || contents == null || tabName == null) {
                    send(result(id, toolResult(true, "openDiff needs new_file_path, new_file_contents and tab_name")))
                    return
                }
                diffStarted()
                val review = server.reviews.open(oldPath ?: newPath, newPath, contents, tabName)
                synchronized(ownedDiffs) { ownedDiffs.add(review) }
                review.verdict.whenComplete { texts, error ->
                    synchronized(ownedDiffs) { ownedDiffs.remove(review) }
                    diffEnded()
                    val payload = if (error != null) {
                        toolResult(true, "Could not show the diff: ${error.message ?: error.javaClass.simpleName}")
                    } else {
                        toolResult(false, *texts.toTypedArray())
                    }
                    send(result(id, payload))
                }
            }
            "close_tab" -> {
                val tabName = str("tab_name")
                if (tabName == null) {
                    send(result(id, toolResult(true, "close_tab needs tab_name")))
                    return
                }
                server.reviews.closeTab(tabName).whenComplete { closed, _ ->
                    send(result(id, toolResult(false, if (closed == true) "TAB_CLOSED" else "TAB_NOT_FOUND")))
                }
            }
            else -> send(errorResponse(id, -32602, "Unknown tool: $name"))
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
            LOG.info("pi diff review: client stopped answering pings; closing its diffs")
            close()
            return
        }
        send(JsonObject().apply {
            addProperty("jsonrpc", "2.0")
            addProperty("id", "ping-${nextPingId.getAndIncrement()}")
            addProperty("method", "ping")
        })
    }

    private fun send(message: JsonObject) {
        if (ws.isClosed) return
        try {
            ws.send(PiIdeServer.GSON.toJson(message))
        } catch (e: IOException) {
            LOG.debug("pi diff review: send failed", e)
            close()
        }
    }

    companion object {
        private const val PING_INTERVAL_S = 10L
        private const val PING_TIMEOUT_S = 35L
        private val JsonNullId: JsonElement = com.google.gson.JsonNull.INSTANCE
        val PLUGIN_VERSION: String =
            McpConnection::class.java.`package`?.implementationVersion ?: "0.1.0"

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

        private fun toolResult(isError: Boolean, vararg texts: String) = JsonObject().apply {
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

        private fun schema(vararg props: Pair<String, String>, required: List<String>) = JsonObject().apply {
            addProperty("type", "object")
            add("properties", JsonObject().apply {
                props.forEach { (name, description) ->
                    add(name, JsonObject().apply {
                        addProperty("type", "string")
                        addProperty("description", description)
                    })
                }
            })
            add("required", JsonArray().apply { required.forEach { add(JsonPrimitive(it)) } })
        }

        private val TOOLS = JsonArray().apply {
            add(JsonObject().apply {
                addProperty("name", "openDiff")
                addProperty(
                    "description",
                    "Shows proposed file contents against the file in the IDE diff viewer and waits. " +
                        "Answers FILE_SAVED plus the final contents when the user accepts, DIFF_REJECTED when the user " +
                        "rejects or closes the tab. Never writes the file.",
                )
                add("inputSchema", schema(
                    "old_file_path" to "Absolute path of the file as it is now",
                    "new_file_path" to "Absolute path the contents are for",
                    "new_file_contents" to "Proposed contents, LF line breaks, no BOM",
                    "tab_name" to "Unique name of the diff tab",
                    required = listOf("old_file_path", "new_file_path", "new_file_contents", "tab_name"),
                ))
            })
            add(JsonObject().apply {
                addProperty("name", "close_tab")
                addProperty("description", "Closes a diff tab opened by openDiff; its openDiff call answers DIFF_REJECTED.")
                add("inputSchema", schema("tab_name" to "Name passed to openDiff", required = listOf("tab_name")))
            })
        }
    }
}
