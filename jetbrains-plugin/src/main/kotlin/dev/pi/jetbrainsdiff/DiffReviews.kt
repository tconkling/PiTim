package dev.pi.jetbrainsdiff

import com.intellij.diff.DiffContentFactory
import com.intellij.diff.chains.SimpleDiffRequestChain
import com.intellij.diff.editor.ChainDiffVirtualFile
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.diff.util.DiffUserDataKeys
import com.intellij.diff.util.DiffUserDataKeysEx
import com.intellij.icons.AllIcons
import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.command.undo.UndoUtil
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.editor.Document
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.fileTypes.FileTypeManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.io.FileUtil
import com.intellij.openapi.util.text.StringUtil
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VfsUtil
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.wm.WindowManager
import com.intellij.util.concurrency.AppExecutorUtil
import com.intellij.util.ui.JBUI
import com.intellij.openapi.ui.Splitter
import com.intellij.openapi.wm.IdeFocusManager
import java.awt.BorderLayout
import java.awt.Component
import java.awt.KeyboardFocusManager
import java.beans.PropertyChangeListener
import java.lang.ref.WeakReference
import javax.swing.JComponent
import javax.swing.SwingUtilities
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.event.WindowAdapter
import java.awt.event.WindowEvent
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import javax.swing.JButton
import javax.swing.JFrame
import javax.swing.JLabel
import javax.swing.JPanel

private val LOG = logger<DiffReviews>()

/**
 * One diff waiting for the user. [verdict] completes with the tool's text contents: `FILE_SAVED` and the final
 * contents, or `DIFF_REJECTED`.
 */
class Review internal constructor(val tabName: String) {
    val verdict = CompletableFuture<List<String>>()

    // EDT only.
    internal var file: ChainDiffVirtualFile? = null
    internal var document: Document? = null

    /**
     * True once the user could have seen the diff: its window was active when it opened, or has been since.
     */
    internal var seen = false
}

/**
 * The diffs pi has open in one project window. Each opens as the selected editor tab without taking keyboard focus
 * or raising the window, and answers when the user accepts, rejects or closes it.
 */
class DiffReviews(private val project: Project) : Disposable {
    // EDT only.
    private val pending = LinkedHashMap<String, Review>()
    private var watchedFrame: JFrame? = null
    private val frameListener = object : WindowAdapter() {
        override fun windowActivated(e: WindowEvent) = markAllSeen()
    }

    // The last component in this window that held focus outside every pi diff: where focus goes back to when a diff
    // the user was working in closes. Usually the terminal running pi.
    private var focusBeforeDiff: WeakReference<Component>? = null
    private val focusListener = PropertyChangeListener { event ->
        val owner = event.newValue as? Component ?: return@PropertyChangeListener
        if (SwingUtilities.getWindowAncestor(owner) === frame && !isInDiff(owner)) {
            focusBeforeDiff = WeakReference(owner)
        }
    }

    init {
        project.messageBus.connect(this).subscribe(FileEditorManagerListener.FILE_EDITOR_MANAGER, object : FileEditorManagerListener {
            override fun fileClosed(source: FileEditorManager, file: VirtualFile) {
                val review = pending.values.firstOrNull { it.file == file } ?: return
                if (!source.isFileOpen(file)) {
                    rejectUnlessReopened(review)
                }
            }
        })
        KeyboardFocusManager.getCurrentKeyboardFocusManager().addPropertyChangeListener("permanentFocusOwner", focusListener)
    }

    private fun diffComponents(): List<JComponent> {
        if (project.isDisposed) return emptyList()
        val manager = FileEditorManager.getInstance(project)
        return pending.values.mapNotNull { it.file }.flatMap { file -> manager.getAllEditors(file).map { it.component } }
    }

    private fun isInDiff(component: Component, review: Review? = null): Boolean {
        val components = if (review == null) {
            diffComponents()
        } else {
            review.file?.let { FileEditorManager.getInstance(project).getAllEditors(it).map { e -> e.component } }.orEmpty()
        }
        return components.any { SwingUtilities.isDescendingFrom(component, it) }
    }

    /**
     * Number of diffs whose window has not been active since they opened.
     */
    val unseenCount: Int
        get() = pending.values.count { !it.seen }

    val frame: JFrame?
        get() = WindowManager.getInstance().getFrame(project)

    fun open(oldPath: String, newPath: String, contents: String, tabName: String): Review {
        val review = Review(tabName)
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                // Refresh off the EDT, so a file pi just created or changed is current.
                val file = LocalFileSystem.getInstance().refreshAndFindFileByPath(FileUtil.toSystemIndependentName(oldPath))
                if (file != null) {
                    // Finding a file the IDE has already loaded doesn't reload its contents.
                    VfsUtil.markDirtyAndRefresh(false, false, false, file)
                }
                ApplicationManager.getApplication().invokeLater({
                    try {
                        show(review, file, newPath, contents)
                    } catch (e: Throwable) {
                        LOG.warn("ide server: cannot show the diff for $newPath", e)
                        review.verdict.completeExceptionally(e)
                        finish(review, listOf(DIFF_REJECTED))
                    }
                }, ModalityState.nonModal())
            } catch (e: Throwable) {
                review.verdict.completeExceptionally(e)
            }
        }
        return review
    }

    /**
     * Closes the diff named `tabName`; its [Review] answers `DIFF_REJECTED`. Completes with false when no such diff is
     * open.
     */
    fun closeTab(tabName: String): CompletableFuture<Boolean> {
        val done = CompletableFuture<Boolean>()
        ApplicationManager.getApplication().invokeLater({
            val review = pending[tabName]
            if (review != null) finish(review, listOf(DIFF_REJECTED))
            done.complete(review != null)
        }, ModalityState.any())
        return done
    }

    /**
     * Answers the diff named `tabName` as if the user clicked Accept or Reject in it: an accepted diff answers with the
     * proposed contents including any edits made in the IDE. Completes with false when no such diff is open.
     */
    fun resolve(tabName: String, accept: Boolean): CompletableFuture<Boolean> {
        val done = CompletableFuture<Boolean>()
        ApplicationManager.getApplication().invokeLater({
            val review = pending[tabName]
            if (review != null) {
                if (accept) accept(review) else finish(review, listOf(DIFF_REJECTED))
            }
            done.complete(review != null)
        }, ModalityState.any())
        return done
    }

    /**
     * The client that asked for `review` is gone: close its tab.
     */
    fun abandon(review: Review) {
        ApplicationManager.getApplication().invokeLater({
            if (pending[review.tabName] === review) finish(review, listOf(DIFF_REJECTED))
            else review.verdict.complete(listOf(DIFF_REJECTED))
        }, ModalityState.any())
    }

    private fun show(review: Review, file: VirtualFile?, newPath: String, contents: String) {
        if (project.isDisposed) throw IllegalStateException("Project is closed")
        if (review.verdict.isDone) return // abandoned before it opened
        if (file != null && file.isDirectory) throw IllegalArgumentException("$newPath is a directory")

        pending[review.tabName]?.let { finish(it, listOf(DIFF_REJECTED)) }

        val oldText = if (file == null) {
            ""
        } else {
            runReadActionBlocking { FileDocumentManager.getInstance().getDocument(file)?.text }
                ?: throw IllegalArgumentException("$newPath is not a text file")
        }
        val fileName = newPath.substringAfterLast('/').substringAfterLast('\\')
        val fileType = file?.fileType ?: FileTypeManager.getInstance().getFileTypeByFileName(fileName)
        val factory = DiffContentFactory.getInstance()
        val left = if (file != null) factory.create(project, oldText, file) else factory.create(project, "", fileType)
        val right = factory.createEditable(project, StringUtil.convertLineSeparators(contents), fileType)
        UndoUtil.disableUndoFor(right.document)

        val request = SimpleDiffRequest(
            review.tabName,
            left,
            right,
            if (file != null) "Current: $newPath" else "New file: $newPath",
            "Proposed (editable)",
        )
        request.putUserData(DiffUserDataKeys.CONTEXT_ACTIONS, listOf(
            object : AnAction("Accept", "Write the proposed contents, with your edits", AllIcons.Actions.Checked) {
                override fun actionPerformed(e: AnActionEvent) = accept(review)
                override fun getActionUpdateThread() = ActionUpdateThread.BGT
            },
            object : AnAction("Reject", "Leave the file unchanged", AllIcons.Actions.Cancel) {
                override fun actionPerformed(e: AnActionEvent) = finish(review, listOf(DIFF_REJECTED))
                override fun getActionUpdateThread() = ActionUpdateThread.BGT
            },
        ))
        val chain = SimpleDiffRequestChain(request)
        chain.putUserData(DiffUserDataKeysEx.BOTTOM_PANEL, bottomPanel(review))

        val diffFile = ChainDiffVirtualFile(chain, review.tabName)
        review.file = diffFile
        review.document = right.document
        pending[review.tabName] = review

        watchFrame()
        review.seen = frame?.isActive == true
        // No focus request: keystrokes stay where the user is typing, and a window in the background stays there.
        FileEditorManager.getInstance(project).openFile(diffFile, false)
        PendingBadge.update()
    }

    private fun bottomPanel(review: Review): JPanel {
        // Not focusable: clicking them leaves the keyboard where it was, e.g. in the terminal.
        val reject = JButton("Reject", AllIcons.Actions.Cancel).apply {
            isFocusable = false
            addActionListener { finish(review, listOf(DIFF_REJECTED)) }
        }
        val accept = JButton("Accept", AllIcons.Actions.Checked).apply {
            isFocusable = false
            addActionListener { accept(review) }
        }
        val buttons = JPanel(FlowLayout(FlowLayout.RIGHT, JBUI.scale(8), 0)).apply {
            isOpaque = false
            add(reject)
            add(accept)
        }
        return object : JPanel(BorderLayout()) {
            override fun getMinimumSize(): Dimension = preferredSize

            // The diff viewer puts this panel under the diff in a splitter at half height. Shrink it to one row.
            override fun addNotify() {
                super.addNotify()
                val splitter = parent as? Splitter ?: return
                splitter.setHonorComponentsMinimumSize(true)
                splitter.isShowDividerControls = false
                splitter.setResizeEnabled(false)
                splitter.proportion = 0.99f
            }
        }.apply {
            border = JBUI.Borders.empty(4, 10)
            add(JLabel("Edit the right side if you like, then accept or reject."), BorderLayout.CENTER)
            add(buttons, BorderLayout.EAST)
        }
    }

    private fun accept(review: Review) {
        val text = review.document?.text ?: return
        finish(review, listOf(FILE_SAVED, text))
    }

    /**
     * Rejects `review`, whose tab just closed, unless the tab reopens within [REOPEN_WAIT_MS] or the project closes.
     */
    private fun rejectUnlessReopened(review: Review) {
        // Dragging a tab to another split or window closes it and then reopens it.
        val rejectIfClosed = Runnable {
            val file = review.file
            if (file != null && project.isOpen && !FileEditorManager.getInstance(project).isFileOpen(file)) {
                finish(review, listOf(DIFF_REJECTED))
            }
        }
        AppExecutorUtil.getAppScheduledExecutorService().schedule(
            { ApplicationManager.getApplication().invokeLater(rejectIfClosed, ModalityState.any()) },
            REOPEN_WAIT_MS,
            TimeUnit.MILLISECONDS,
        )
    }

    private fun finish(review: Review, texts: List<String>) {
        val focusOwner = KeyboardFocusManager.getCurrentKeyboardFocusManager().permanentFocusOwner
        val focusWasInDiff = focusOwner != null && isInDiff(focusOwner, review)
        if (pending[review.tabName] === review) pending.remove(review.tabName)
        review.verdict.complete(texts)
        review.file?.let { file ->
            review.file = null
            if (!project.isDisposed) FileEditorManager.getInstance(project).closeFile(file)
        }
        if (focusWasInDiff) restoreFocus()
        PendingBadge.update()
    }

    /**
     * Puts focus back where it was before the user went into the diff, once closing the tab has settled.
     */
    private fun restoreFocus() {
        val target = focusBeforeDiff?.get() ?: return
        ApplicationManager.getApplication().invokeLater({
            if (!project.isDisposed && target.isShowing) {
                IdeFocusManager.getInstance(project).requestFocus(target, true)
            }
        }, ModalityState.any())
    }

    private fun markAllSeen() {
        if (pending.values.all { it.seen }) return
        pending.values.forEach { it.seen = true }
        PendingBadge.update()
    }

    private fun watchFrame() {
        val current = frame
        if (current === watchedFrame) return
        watchedFrame?.removeWindowListener(frameListener)
        current?.addWindowListener(frameListener)
        watchedFrame = current
    }

    override fun dispose() {
        KeyboardFocusManager.getCurrentKeyboardFocusManager().removePropertyChangeListener("permanentFocusOwner", focusListener)
        focusBeforeDiff = null
        // Sends no verdicts, because the user hasn't answered. `Endpoint.close` disconnects the agents.
        pending.clear()
        watchedFrame?.removeWindowListener(frameListener)
        watchedFrame = null
        PendingBadge.update()
    }

    companion object {
        const val FILE_SAVED = "FILE_SAVED"
        const val DIFF_REJECTED = "DIFF_REJECTED"
        private const val REOPEN_WAIT_MS = 600L
    }
}
