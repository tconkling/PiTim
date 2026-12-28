package dev.pi.jetbrainsdiff

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.IOException
import java.net.URI
import java.net.http.HttpClient
import java.net.http.WebSocket
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** An agent connected to one of the plugin's servers, with the token from the server's lock file. */
internal class TestClient(server: IdeServer, flavor: Flavor, authToken: String = readAuthToken(server, flavor)) : AutoCloseable {
    private val answers = ConcurrentHashMap<Int, CompletableFuture<JsonObject>>()
    private val notifications = LinkedBlockingQueue<JsonObject>()
    private val nextId = AtomicInteger()

    private val socket: WebSocket = HttpClient.newHttpClient().newWebSocketBuilder()
        .header(flavor.authHeader, authToken)
        .subprotocols("mcp")
        .buildAsync(URI("ws://127.0.0.1:${server.port(flavor)}/"), Listener())
        .get(TIMEOUT_S, TimeUnit.SECONDS)

    /** Calls a tool and returns the texts of its result once it answers. */
    fun call(tool: String, vararg arguments: Pair<String, String>): CompletableFuture<List<String>> {
        val id = nextId.incrementAndGet()
        val answer = CompletableFuture<JsonObject>()
        answers[id] = answer
        val request = mapOf(
            "jsonrpc" to "2.0",
            "id" to id,
            "method" to "tools/call",
            "params" to mapOf("name" to tool, "arguments" to mapOf(*arguments)),
        )
        socket.sendText(IdeServer.GSON.toJson(request), true).get(TIMEOUT_S, TimeUnit.SECONDS)
        return answer.thenApply { message ->
            message.getAsJsonObject("result").getAsJsonArray("content").map { it.asJsonObject.get("text").asString }
        }
    }

    fun openDiff(file: Path, contents: String, tabName: String): CompletableFuture<List<String>> = call(
        "openDiff",
        "old_file_path" to file.toString(),
        "new_file_path" to file.toString(),
        "new_file_contents" to contents,
        "tab_name" to tabName,
    )

    /** Returns the next notification from the server, waiting for it if necessary. */
    fun nextNotification(): JsonObject =
        notifications.poll(TIMEOUT_S, TimeUnit.SECONDS) ?: error("No notification within $TIMEOUT_S s")

    override fun close() = socket.abort()

    private inner class Listener : WebSocket.Listener {
        private val text = StringBuilder()

        override fun onText(webSocket: WebSocket, data: CharSequence, last: Boolean): CompletionStage<*>? {
            text.append(data)
            if (last) {
                val message = JsonParser.parseString(text.toString()).asJsonObject
                text.clear()
                if (message.has("id")) answers.remove(message.get("id").asInt)!!.complete(message) else notifications.add(message)
            }
            webSocket.request(1)
            return null
        }

        override fun onClose(webSocket: WebSocket, statusCode: Int, reason: String): CompletionStage<*>? {
            failWaitingCalls()
            return null
        }

        override fun onError(webSocket: WebSocket, error: Throwable) = failWaitingCalls()

        private fun failWaitingCalls() = answers.values.forEach { it.completeExceptionally(IOException("Disconnected")) }
    }

    companion object {
        private fun readAuthToken(server: IdeServer, flavor: Flavor): String {
            val lockFile = flavor.lockDir.resolve("${server.port(flavor)}.lock")
            return JsonParser.parseString(Files.readString(lockFile)).asJsonObject.get("authToken").asString
        }
    }
}

internal const val TIMEOUT_S = 10L

/** Waits for a tool's answer. */
internal fun <T> CompletableFuture<T>.await(): T = get(TIMEOUT_S, TimeUnit.SECONDS)

/** Waits until [condition] holds, or fails with the [event] that didn't happen. */
internal fun waitUntil(event: String, condition: () -> Boolean) {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(TIMEOUT_S)
    while (!condition()) {
        check(System.nanoTime() < deadline) { "Timed out waiting for $event" }
        Thread.sleep(10)
    }
}
