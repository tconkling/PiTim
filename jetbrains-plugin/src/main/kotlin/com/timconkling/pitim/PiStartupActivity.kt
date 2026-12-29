package com.timconkling.pitim

import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity

class PiStartupActivity : ProjectActivity {
    override suspend fun execute(project: Project) {
        IdeServer.getInstance(project).start()
    }
}
