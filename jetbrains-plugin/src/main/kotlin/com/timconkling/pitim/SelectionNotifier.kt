package com.timconkling.pitim

import com.google.gson.JsonObject
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.LogicalPosition
import com.intellij.openapi.editor.event.SelectionEvent
import com.intellij.openapi.editor.event.SelectionListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.util.Alarm

/**
 * Tells Claude Code what is selected in this window's current editor (`selection_changed`), as the Claude Code plugin
 * does: on every selection change in the selected text editor, when another editor tab is selected, and when the
 * file last reported closes. Changes within [DELAY_MS] are sent once.
 */
class SelectionNotifier(private val server: IdeServer) : Disposable {
    private val project = server.project
    private val alarm = Alarm(Alarm.ThreadToUse.SWING_THREAD, this)

    // EDT only.
    private var lastSentFile: VirtualFile? = null

    fun start() {
        ApplicationManager.getApplication().invokeLater({
            if (project.isDisposed) return@invokeLater
            EditorFactory.getInstance().eventMulticaster.addSelectionListener(object : SelectionListener {
                override fun selectionChanged(e: SelectionEvent) {
                    if (e.editor.project === project && e.editor === selectedEditor()) schedule()
                }
            }, this)
            project.messageBus.connect(this).subscribe(FileEditorManagerListener.FILE_EDITOR_MANAGER, object : FileEditorManagerListener {
                override fun selectionChanged(event: FileEditorManagerEvent) = schedule()

                override fun fileClosed(source: FileEditorManager, file: VirtualFile) {
                    if (file == lastSentFile && !source.isFileOpen(file)) schedule()
                }
            })
        }, ModalityState.any())
    }

    /**
     * Sends the current selection now, e.g. to a client that just connected.
     */
    fun sendNow() {
        ApplicationManager.getApplication().invokeLater({ send() }, ModalityState.any())
    }

    private fun schedule() {
        alarm.cancelAllRequests()
        alarm.addRequest({ send() }, DELAY_MS)
    }

    private fun selectedEditor(): Editor? =
        if (project.isDisposed) null else FileEditorManager.getInstance(project).selectedTextEditor

    private fun send() {
        if (project.isDisposed || server.endpoint(Flavor.CLAUDE)?.hasClients != true) return
        val editor = selectedEditor()
        val file = editor?.let { FileDocumentManager.getInstance().getFile(it.document) }
        val params = if (editor != null && file != null && file.isInLocalFileSystem) {
            lastSentFile = file
            val selection = editor.selectionModel
            JsonObject().apply {
                add("selection", range(
                    editor.offsetToLogicalPosition(selection.selectionStart),
                    editor.offsetToLogicalPosition(selection.selectionEnd),
                ))
                selection.selectedText?.let { addProperty("text", it) }
                addProperty("filePath", file.path)
            }
        } else {
            lastSentFile = null
            JsonObject().apply { add("selection", range(LogicalPosition(0, 0), LogicalPosition(0, 0))) }
        }
        server.notifyClaude("selection_changed", params)
    }

    override fun dispose() {}

    companion object {
        private const val DELAY_MS = 50

        fun position(p: LogicalPosition) = JsonObject().apply {
            addProperty("line", p.line)
            addProperty("character", p.column)
        }

        fun range(start: LogicalPosition, end: LogicalPosition) = JsonObject().apply {
            add("start", position(start))
            add("end", position(end))
        }
    }
}
