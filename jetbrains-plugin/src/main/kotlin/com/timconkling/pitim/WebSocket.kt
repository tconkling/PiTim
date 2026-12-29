package com.timconkling.pitim

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64

/**
 * The server side of one RFC 6455 WebSocket: the opening handshake, then text messages in both directions.
 * Enough for a local MCP client; no extensions, no compression.
 */
class WebSocket private constructor(private val socket: Socket, private val input: InputStream) {
    private val output: OutputStream = socket.getOutputStream()
    private val writeLock = Any()

    @Volatile
    var isClosed = false
        private set

    /**
     * Reads the next text message, answering pings and skipping pongs along the way. Returns null once the peer closes
     * the connection.
     */
    fun receive(): String? {
        val message = ByteArrayOutputStream()
        var messageOpcode = -1
        while (true) {
            val b0 = input.read()
            if (b0 < 0) return null
            val b1 = readByte()
            val fin = b0 and 0x80 != 0
            val opcode = b0 and 0x0F
            val masked = b1 and 0x80 != 0
            var length = (b1 and 0x7F).toLong()
            if (length == 126L) {
                length = ((readByte() shl 8) or readByte()).toLong()
            } else if (length == 127L) {
                length = 0
                repeat(8) { length = (length shl 8) or readByte().toLong() }
            }
            if (length > MAX_MESSAGE_BYTES || message.size() + length > MAX_MESSAGE_BYTES) {
                throw IOException("WebSocket message too large")
            }
            val mask = if (masked) ByteArray(4).also { readFully(it) } else null
            val payload = ByteArray(length.toInt())
            readFully(payload)
            if (mask != null) {
                for (i in payload.indices) payload[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
            }
            when (opcode) {
                OP_CLOSE -> {
                    sendFrame(OP_CLOSE, payload.copyOf(minOf(payload.size, 2)))
                    close()
                    return null
                }
                OP_PING -> sendFrame(OP_PONG, payload)
                OP_PONG -> {}
                OP_TEXT, OP_BINARY, OP_CONTINUATION -> {
                    if (opcode != OP_CONTINUATION) messageOpcode = opcode
                    message.write(payload)
                    if (fin) {
                        if (messageOpcode == OP_TEXT) return message.toString(StandardCharsets.UTF_8)
                        message.reset()
                    }
                }
                else -> throw IOException("Unknown WebSocket opcode $opcode")
            }
        }
    }

    fun send(text: String) {
        sendFrame(OP_TEXT, text.toByteArray(StandardCharsets.UTF_8))
    }

    fun close() {
        if (isClosed) return
        isClosed = true
        try {
            socket.close()
        } catch (_: IOException) {
        }
    }

    private fun sendFrame(opcode: Int, payload: ByteArray) {
        synchronized(writeLock) {
            if (isClosed) throw IOException("WebSocket closed")
            val header = ByteArrayOutputStream()
            header.write(0x80 or opcode)
            when {
                payload.size < 126 -> header.write(payload.size)
                payload.size <= 0xFFFF -> {
                    header.write(126)
                    header.write(payload.size shr 8)
                    header.write(payload.size and 0xFF)
                }
                else -> {
                    header.write(127)
                    val len = payload.size.toLong()
                    for (shift in 56 downTo 0 step 8) header.write(((len shr shift) and 0xFF).toInt())
                }
            }
            output.write(header.toByteArray())
            output.write(payload)
            output.flush()
        }
    }

    private fun readByte(): Int {
        val b = input.read()
        if (b < 0) throw EOFException()
        return b
    }

    private fun readFully(buffer: ByteArray) {
        var offset = 0
        while (offset < buffer.size) {
            val n = input.read(buffer, offset, buffer.size - offset)
            if (n < 0) throw EOFException()
            offset += n
        }
    }

    companion object {
        private const val OP_CONTINUATION = 0
        private const val OP_TEXT = 1
        private const val OP_BINARY = 2
        private const val OP_CLOSE = 8
        private const val OP_PING = 9
        private const val OP_PONG = 10
        private const val MAX_MESSAGE_BYTES = 256L * 1024 * 1024
        private const val ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

        /**
         * Reads the HTTP upgrade request from `socket` and completes the handshake if `authorize` accepts its headers
         * (names lower-cased). Answers with an HTTP error and returns null otherwise.
         */
        fun accept(socket: Socket, authorize: (Map<String, String>) -> Boolean): WebSocket? {
            val input = BufferedInputStream(socket.getInputStream())
            val requestLine = readLine(input) ?: return null
            val headers = HashMap<String, String>()
            while (true) {
                val line = readLine(input) ?: return null
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
            }
            val out = socket.getOutputStream()
            fun refuse(status: String) {
                out.write("HTTP/1.1 $status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
                out.flush()
                socket.close()
            }
            val key = headers["sec-websocket-key"]
            if (!requestLine.startsWith("GET ") || key == null || !headers["upgrade"].equals("websocket", ignoreCase = true)) {
                refuse("400 Bad Request")
                return null
            }
            if (!authorize(headers)) {
                refuse("401 Unauthorized")
                return null
            }
            val acceptKey = Base64.getEncoder().encodeToString(
                MessageDigest.getInstance("SHA-1").digest((key + ACCEPT_GUID).toByteArray(StandardCharsets.US_ASCII)),
            )
            val protocols = headers["sec-websocket-protocol"]?.split(',')?.map { it.trim() }.orEmpty()
            val response = buildString {
                append("HTTP/1.1 101 Switching Protocols\r\n")
                append("Upgrade: websocket\r\n")
                append("Connection: Upgrade\r\n")
                append("Sec-WebSocket-Accept: $acceptKey\r\n")
                if ("mcp" in protocols) append("Sec-WebSocket-Protocol: mcp\r\n")
                append("\r\n")
            }
            out.write(response.toByteArray(StandardCharsets.US_ASCII))
            out.flush()
            return WebSocket(socket, input)
        }

        private fun readLine(input: InputStream): String? {
            val line = ByteArrayOutputStream()
            while (true) {
                val b = input.read()
                if (b < 0) return null
                if (b == '\n'.code) break
                if (line.size() > 16 * 1024) throw IOException("HTTP header line too long")
                line.write(b)
            }
            return line.toString(StandardCharsets.ISO_8859_1).trimEnd('\r')
        }
    }
}
