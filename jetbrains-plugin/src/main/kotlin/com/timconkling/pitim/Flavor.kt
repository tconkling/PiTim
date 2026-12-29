package com.timconkling.pitim

import java.nio.file.Path

/**
 * A client this plugin serves. Each gets its own port, lock file directory, auth header and terminal variables; the
 * tools behave the same for both.
 */
enum class Flavor(
    val label: String,
    val lockDir: Path,
    /** Lower-case, as [WebSocket.accept] hands headers over. */
    val authHeader: String,
    val serverName: String,
    val serverVersion: String,
    val portEnvVar: String,
) {
    PI(
        label = "pi",
        lockDir = Path.of(System.getProperty("user.home"), ".pi", "ide"),
        authHeader = "x-pi-ide-authorization",
        serverName = "pi-jetbrains-diff",
        serverVersion = McpConnection.PLUGIN_VERSION,
        portEnvVar = "PI_IDE_PORT",
    ),

    /**
     * Claude Code, which looks for the Claude Code JetBrains plugin. The server name tells the CLI it talks to a
     * JetBrains IDE; the version is the plugin release whose protocol this follows.
     */
    CLAUDE(
        label = "Claude Code",
        lockDir = Path.of(System.getProperty("user.home"), ".claude", "ide"),
        authHeader = "x-claude-code-ide-authorization",
        serverName = "Claude Code JetBrains Plugin",
        serverVersion = "0.1.17-beta",
        portEnvVar = "CLAUDE_CODE_SSE_PORT",
    ),
}
