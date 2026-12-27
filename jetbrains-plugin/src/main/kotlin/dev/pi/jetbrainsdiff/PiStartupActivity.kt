package dev.pi.jetbrainsdiff

import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity

class PiStartupActivity : ProjectActivity {
    override suspend fun execute(project: Project) {
        PiIdeServer.getInstance(project).start()
    }
}
