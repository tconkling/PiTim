package dev.pi.jetbrainsdiff

import com.intellij.openapi.project.Project
import org.jetbrains.plugins.terminal.startup.MutableShellExecOptions
import org.jetbrains.plugins.terminal.startup.ShellExecOptionsCustomizer

/**
 * Tells pi in a terminal of this window which server is its own: `PI_IDE_PORT`.
 */
class PiTerminalCustomizer : ShellExecOptionsCustomizer {
    override fun customizeExecOptions(project: Project, shellExecOptions: MutableShellExecOptions) {
        val server = PiIdeServer.getInstance(project)
        server.start()
        if (server.port > 0) shellExecOptions.setEnvironmentVariable(PORT_ENV_VAR, server.port.toString())
    }

    companion object {
        const val PORT_ENV_VAR = "PI_IDE_PORT"
    }
}
