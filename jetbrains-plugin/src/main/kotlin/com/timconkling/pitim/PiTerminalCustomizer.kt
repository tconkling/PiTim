package com.timconkling.pitim

import com.intellij.openapi.project.Project
import org.jetbrains.plugins.terminal.startup.MutableShellExecOptions
import org.jetbrains.plugins.terminal.startup.ShellExecOptionsCustomizer

/**
 * Tells pi and Claude Code in a terminal of this window which server is theirs: `PI_IDE_PORT`, and for Claude Code
 * `CLAUDE_CODE_SSE_PORT` and `ENABLE_IDE_INTEGRATION` as the Claude Code plugin sets them. Also keeps Claude Code
 * from installing the Claude Code plugin, which this plugin replaces.
 */
class PiTerminalCustomizer : ShellExecOptionsCustomizer {
    override fun customizeExecOptions(project: Project, shellExecOptions: MutableShellExecOptions) {
        val server = IdeServer.getInstance(project)
        server.start()
        for (flavor in Flavor.entries) {
            val port = server.port(flavor)
            if (port > 0) shellExecOptions.setEnvironmentVariable(flavor.portEnvVar, port.toString())
        }
        if (server.port(Flavor.CLAUDE) > 0) {
            shellExecOptions.setEnvironmentVariable("ENABLE_IDE_INTEGRATION", "true")
            shellExecOptions.setEnvironmentVariable("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", "true")
        }
    }
}
