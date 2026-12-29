package com.timconkling.pitim

import com.google.gson.JsonObject
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindowManager
import org.jetbrains.plugins.terminal.TerminalToolWindowManager

/**
 * Sends the current file, with the selected lines if any, to Claude Code as an at-mention (`at_mentioned`), then puts
 * the keyboard in Claude's terminal tab so you can go on typing there.
 */
class SendToClaudeAction : AnAction() {
    override fun getActionUpdateThread() = ActionUpdateThread.EDT

    override fun update(e: AnActionEvent) {
        val project = e.project
        val endpoint = project?.getServiceIfCreated(IdeServer::class.java)?.endpoint(Flavor.CLAUDE)
        e.presentation.isEnabledAndVisible = endpoint != null
        e.presentation.isEnabled = endpoint?.hasClients == true && getEditor(e, project)?.let { getMention(project, it) } != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val mention = getEditor(e, project)?.let { getMention(project, it) } ?: return
        IdeServer.getInstance(project).notifyClaude("at_mentioned", mention)
        focusClaudeTerminal(project)
    }

    private fun getEditor(e: AnActionEvent, project: Project): Editor? =
        e.getData(CommonDataKeys.EDITOR) ?: FileEditorManager.getInstance(project).selectedTextEditor

    /**
     * Returns the `at_mentioned` parameters for what `editor` shows, or null if it isn't a file on disk.
     */
    private fun getMention(project: Project, editor: Editor): JsonObject? {
        val reviewedPath = IdeServer.getInstance(project).reviews.getReviewedPath(editor.document)
        if (reviewedPath != null) {
            // No line numbers: those of the proposal don't match the file on disk.
            return JsonObject().apply { addProperty("filePath", reviewedPath) }
        }
        val file = FileDocumentManager.getInstance().getFile(editor.document)
        if (file == null || !file.isInLocalFileSystem) {
            return null
        }
        val selection = editor.selectionModel
        val start = editor.offsetToLogicalPosition(selection.selectionStart)
        val end = editor.offsetToLogicalPosition(selection.selectionEnd)
        return JsonObject().apply {
            addProperty("filePath", file.path)
            if (start != end) {
                addProperty("lineStart", start.line)
                addProperty("lineEnd", end.line)
            }
        }
    }

    /**
     * Activates the terminal tab whose title names Claude Code, or the terminal tool window as it is.
     */
    private fun focusClaudeTerminal(project: Project) {
        val toolWindow = ToolWindowManager.getInstance(project).getToolWindow("Terminal") ?: return
        val contents = toolWindow.contentManager.contents
        val claude = contents.firstOrNull { content ->
            val title = TerminalToolWindowManager.findWidgetByContent(content)?.terminalTitle?.buildTitle() ?: content.displayName
            title?.contains("Claude", ignoreCase = true) == true
        }
        if (claude != null) toolWindow.contentManager.setSelectedContent(claude)
        toolWindow.activate(null, true)
    }
}
