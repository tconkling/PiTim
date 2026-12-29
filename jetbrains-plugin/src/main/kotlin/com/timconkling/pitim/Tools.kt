package com.timconkling.pitim

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.intellij.codeInsight.actions.ReformatCodeProcessor
import com.intellij.codeInsight.daemon.DaemonCodeAnalyzer
import com.intellij.codeInsight.daemon.impl.DaemonCodeAnalyzerEx
import com.intellij.codeInsight.daemon.impl.HighlightInfo
import com.intellij.lang.annotation.HighlightSeverity
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.ScrollType
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditor
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.TextEditor
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.io.FileUtil
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VfsUtil
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiManager
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

private val LOG = logger<Tools>()

/**
 * The MCP tools other than `openDiff` (which [McpConnection] handles, as it owns the diff). Names, input schemas and
 * answers follow the Claude Code JetBrains plugin 0.1.17-beta; the differences are that nothing here takes keyboard
 * focus or raises a window.
 */
object Tools {
    private const val DIAGNOSTICS_TIMEOUT_S = 5L

    private val CLAUDE_TOOLS = listOf("openDiff", "close_tab", "openFile", "open_files", "get_all_opened_file_paths", "reformat_file", "getDiagnostics")
    private val PI_TOOLS = CLAUDE_TOOLS + "resolve_diff"

    fun has(flavor: Flavor, name: String) = name in names(flavor)

    private fun names(flavor: Flavor) = if (flavor == Flavor.CLAUDE) CLAUDE_TOOLS else PI_TOOLS

    fun definitions(flavor: Flavor): JsonArray = JsonArray().apply { names(flavor).forEach { add(DEFINITIONS.getValue(it)) } }

    fun str(args: JsonObject, key: String): String? = args.get(key)?.takeIf { it.isJsonPrimitive }?.asString

    private fun bool(args: JsonObject, key: String): Boolean =
        args.get(key)?.takeIf { it.isJsonPrimitive }?.asJsonPrimitive?.let { if (it.isBoolean) it.asBoolean else it.asString == "true" } ?: false

    /**
     * A path from a client: a plain path, a `file://` URI, or Claude Code's `_claude_fs_right:` diff path.
     */
    fun toPath(raw: String): String = raw.removePrefix("file://").removePrefix("_claude_fs_right:")

    private fun ok(text: String = "OK") = MCP.ok(text)

    fun call(server: IdeServer, flavor: Flavor, name: String, args: JsonObject): CompletableFuture<JsonObject> = when (name) {
        "close_tab" -> closeTab(server, args)
        "resolve_diff" -> resolveDiff(server, args)
        "openFile" -> openFile(server, args)
        "open_files" -> openFiles(server, args)
        "get_all_opened_file_paths" -> onEdt { getAllOpenedFilePaths(server) }
        "reformat_file" -> reformatFile(server, args)
        "getDiagnostics" -> getDiagnostics(server, args)
        else -> CompletableFuture.completedFuture(MCP.error("Unknown tool: $name"))
    }

    private fun <T> onEdt(block: () -> T): CompletableFuture<T> {
        val future = CompletableFuture<T>()
        ApplicationManager.getApplication().invokeLater({
            try {
                future.complete(block())
            } catch (e: Throwable) {
                future.completeExceptionally(e)
            }
        }, ModalityState.any())
        return future
    }

    private fun <T> onPool(block: () -> T): CompletableFuture<T> =
        CompletableFuture.supplyAsync({ block() }, { ApplicationManager.getApplication().executeOnPooledThread(it) })

    /**
     * Returns the file or directory at `path` with its current contents on disk, or null if there is none. Blocks, so
     * call it off the EDT.
     */
    fun refreshAndFindFile(path: String): VirtualFile? {
        val file = LocalFileSystem.getInstance().refreshAndFindFileByPath(FileUtil.toSystemIndependentName(path))
        if (file != null) {
            // Finding a file the IDE has already loaded doesn't reload its contents.
            VfsUtil.markDirtyAndRefresh(false, false, false, file)
        }
        return file
    }

    private fun findFile(path: String): VirtualFile? =
        refreshAndFindFile(toPath(path))?.takeIf { it.isValid && !it.isDirectory }

    /**
     * Closes a diff by the tab name given to `openDiff`, or an editor tab by its file's absolute path.
     */
    private fun closeTab(server: IdeServer, args: JsonObject): CompletableFuture<JsonObject> {
        val tabName = str(args, "tab_name") ?: return CompletableFuture.completedFuture(MCP.error("close_tab needs tab_name"))
        return server.reviews.closeTab(tabName).thenCompose { closedDiff ->
            if (closedDiff) {
                CompletableFuture.completedFuture(ok())
            } else {
                onEdt {
                    val manager = FileEditorManager.getInstance(server.project)
                    val path = FileUtil.toSystemIndependentName(toPath(tabName))
                    val file = manager.openFiles.firstOrNull { it.path == path }
                    if (file != null) {
                        manager.closeFile(file)
                        ok()
                    } else {
                        ok("Tab not found")
                    }
                }
            }
        }
    }

    private fun resolveDiff(server: IdeServer, args: JsonObject): CompletableFuture<JsonObject> {
        val tabName = str(args, "tab_name")
        val verdict = str(args, "verdict")
        if (tabName == null || (verdict != "accept" && verdict != "reject")) {
            return CompletableFuture.completedFuture(MCP.error("resolve_diff needs tab_name and verdict: accept or reject"))
        }
        return server.reviews.resolve(tabName, verdict == "accept").thenApply { found -> ok(if (found) "RESOLVED" else "TAB_NOT_FOUND") }
    }

    /**
     * Opens a file as the selected tab without moving focus or raising the window, whatever `makeFrontmost` says.
     * Selects from `startText` to `endText` (or the end of its line) when given.
     */
    private fun openFile(server: IdeServer, args: JsonObject): CompletableFuture<JsonObject> {
        LOG.info("ide server: openFile $args")
        val path = str(args, "filePath") ?: return CompletableFuture.completedFuture(MCP.error("openFile needs filePath"))
        val startText = str(args, "startText")?.takeIf { it.isNotEmpty() }
        val endText = str(args, "endText")?.takeIf { it.isNotEmpty() }
        val selectToEndOfLine = bool(args, "selectToEndOfLine")
        return onPool { findFile(path) }.thenCompose { file ->
            onEdt {
                if (file != null && !server.project.isDisposed) {
                    val editors = FileEditorManager.getInstance(server.project).openFile(file, false)
                    if (startText != null) select(editors, startText, endText, selectToEndOfLine)
                }
                ok()
            }
        }
    }

    private fun select(editors: Array<FileEditor>, startText: String, endText: String?, toEndOfLine: Boolean) {
        val editor = editors.filterIsInstance<TextEditor>().firstOrNull()?.editor ?: return
        val text = editor.document.charsSequence.toString()
        val start = text.indexOf(startText).takeIf { it >= 0 } ?: return
        var end = if (endText != null) {
            text.indexOf(endText, start).takeIf { it >= 0 }?.let { it + endText.length } ?: (start + startText.length)
        } else {
            start + startText.length
        }
        if (toEndOfLine) end = editor.document.getLineEndOffset(editor.document.getLineNumber(end))
        editor.caretModel.moveToOffset(start)
        editor.selectionModel.setSelection(start, end)
        editor.scrollingModel.scrollToCaret(ScrollType.CENTER)
    }

    private fun openFiles(server: IdeServer, args: JsonObject): CompletableFuture<JsonObject> {
        val paths = args.get("file_paths")?.takeIf { it.isJsonArray }?.asJsonArray?.mapNotNull { it.takeIf { e -> e.isJsonPrimitive }?.asString }.orEmpty()
        return onPool { paths.map { it to findFile(it) } }.thenCompose { found ->
            onEdt {
                val opened = found.filter { (_, file) -> file != null }.map { (path, file) ->
                    FileEditorManager.getInstance(server.project).openFile(file!!, false)
                    path
                }
                ok(IdeServer.GSON.toJson(JsonObject().apply { add("file_paths", McpConnection.stringArray(opened)) }))
            }
        }
    }

    private fun getAllOpenedFilePaths(server: IdeServer): JsonObject =
        ok(FileEditorManager.getInstance(server.project).openFiles.filter { it.isInLocalFileSystem }.joinToString("\n") { it.path })

    /**
     * Reformats a file and saves it, so an agent that reads it from disk gets the new formatting.
     */
    private fun reformatFile(server: IdeServer, args: JsonObject): CompletableFuture<JsonObject> {
        val path = str(args, "file_path") ?: return CompletableFuture.completedFuture(MCP.error("reformat_file needs file_path"))
        return onPool { findFile(path) }.thenCompose { file ->
            val done = CompletableFuture<JsonObject>()
            ApplicationManager.getApplication().invokeLater({
                try {
                    val psi = file?.let { runReadActionBlocking { PsiManager.getInstance(server.project).findFile(it) } }
                    if (file == null || psi == null) {
                        done.complete(ok("File not found"))
                    } else if (!file.isWritable) {
                        // `ReformatCodeProcessor` never runs its post-runnable for a file it can't write.
                        done.complete(MCP.error("File is read-only"))
                    } else {
                        ReformatCodeProcessor(psi, false).apply {
                            setPostRunnable {
                                val documents = FileDocumentManager.getInstance()
                                documents.getDocument(file)?.let { documents.saveDocument(it) }
                                done.complete(ok())
                            }
                        }.run()
                    }
                } catch (e: Throwable) {
                    done.completeExceptionally(e)
                }
            }, ModalityState.nonModal())
            done
        }
    }

    /**
     * The errors and warnings the IDE shows for a file, or for the selected editor's file without `uri`, as
     * `[{uri, diagnostics: [{message, severity, range}]}]`. Waits up to 5 s for the IDE to finish analyzing the file.
     * The IDE only analyzes files that are visible in an editor, so for any other file this says that at once.
     */
    private fun getDiagnostics(server: IdeServer, args: JsonObject): CompletableFuture<JsonObject> {
        val project = server.project
        val uri = str(args, "uri")?.takeIf { it.isNotEmpty() }
        return onPool { uri?.let { findFile(it) } }.thenCompose { found ->
            val done = CompletableFuture<JsonObject>()
            ApplicationManager.getApplication().invokeLater({
                val file = found ?: if (uri == null) FileEditorManager.getInstance(project).selectedTextEditor
                    ?.let { FileDocumentManager.getInstance().getFile(it.document) } else null
                val psi = file?.let { runReadActionBlocking { PsiManager.getInstance(project).findFile(it) } }
                val document = file?.let { FileDocumentManager.getInstance().getDocument(it) }
                if (file == null || psi == null || document == null) {
                    done.complete(ok("File not found"))
                    return@invokeLater
                }
                if (file !in FileEditorManager.getInstance(project).selectedFiles) {
                    done.complete(ok("Not analyzed: the IDE only analyzes files that are visible in an editor"))
                    return@invokeLater
                }
                val connection = project.messageBus.connect(server)
                connection.subscribe(DaemonCodeAnalyzer.DAEMON_EVENT_TOPIC, object : DaemonCodeAnalyzer.DaemonListener {
                    override fun daemonFinished(fileEditors: Collection<FileEditor>) {
                        if (runReadActionBlocking { DaemonCodeAnalyzerEx.getInstanceEx(project).isErrorAnalyzingFinished(psi) }) {
                            connection.disconnect()
                            ApplicationManager.getApplication().invokeLater(
                                { done.complete(ok(diagnosticsJson(file, document, project))) },
                                ModalityState.any(),
                            )
                        }
                    }
                })
                PsiDocumentManager.getInstance(project).commitDocument(document)
                DaemonCodeAnalyzer.getInstance(project).restart(psi, "getDiagnostics")
                done.orTimeout(DIAGNOSTICS_TIMEOUT_S, TimeUnit.SECONDS).exceptionally {
                    connection.disconnect()
                    ok("Timeout getting diagnostics")
                }
            }, ModalityState.nonModal()) // `commitDocument` isn't allowed under `any()`
            done.exceptionally { ok("Timeout getting diagnostics") }
        }
    }

    private fun diagnosticsJson(file: VirtualFile, document: Document, project: com.intellij.openapi.project.Project): String {
        val diagnostics = JsonArray()
        runReadActionBlocking {
            DaemonCodeAnalyzerEx.processHighlights(document, project, HighlightSeverity.WEAK_WARNING, 0, document.textLength) { info: HighlightInfo ->
                val message = info.description
                if (message != null) {
                    diagnostics.add(JsonObject().apply {
                        addProperty("message", message)
                        addProperty("severity", severity(info.severity))
                        add("range", JsonObject().apply {
                            add("start", position(document, info.startOffset))
                            add("end", position(document, info.endOffset))
                        })
                    })
                }
                true
            }
        }
        val result = JsonArray().apply {
            add(JsonObject().apply {
                addProperty("uri", "file://${file.path}")
                add("diagnostics", diagnostics)
            })
        }
        return IdeServer.GSON.toJson(result)
    }

    private fun position(document: Document, offset: Int): JsonObject {
        val clamped = offset.coerceIn(0, document.textLength)
        val line = document.getLineNumber(clamped)
        return JsonObject().apply {
            addProperty("line", line)
            addProperty("character", clamped - document.getLineStartOffset(line))
        }
    }

    private fun severity(severity: HighlightSeverity): String = when (severity.name) {
        "ERROR" -> "Error"
        "WARNING" -> "Warning"
        "HINT" -> "Hint"
        else -> "Info"
    }

    private fun schema(required: List<String>?, vararg props: Pair<String, String>) = JsonObject().apply {
        add("properties", JsonObject().apply {
            props.forEach { (name, type) -> add(name, JsonObject().apply { addProperty("type", type) }) }
        })
        if (required != null) add("required", McpConnection.stringArray(required))
        addProperty("type", "object")
    }

    private fun tool(name: String, description: String, inputSchema: JsonObject) = JsonObject().apply {
        addProperty("name", name)
        addProperty("description", description)
        add("inputSchema", inputSchema)
    }

    private val DEFINITIONS: Map<String, JsonObject> = listOf(
        tool(
            "openDiff",
            "Opens a diff in the IDE",
            schema(
                listOf("old_file_path", "new_file_path", "new_file_contents", "tab_name"),
                "old_file_path" to "string", "new_file_path" to "string", "new_file_contents" to "string", "tab_name" to "string",
            ),
        ),
        tool(
            "close_tab",
            "Closes a tab in the IDE, given either the tab_name used in openDiff or the\nabsolute file path.",
            schema(listOf("tab_name"), "tab_name" to "string"),
        ),
        tool(
            "openFile",
            "Opens the specified file in the IDE",
            schema(
                listOf("filePath", "preview", "selectToEndOfLine", "makeFrontmost"),
                "filePath" to "string", "preview" to "boolean", "startText" to "string", "endText" to "string",
                "selectToEndOfLine" to "boolean", "makeFrontmost" to "boolean",
            ),
        ),
        tool(
            "open_files",
            "Opens the specified files in the IDE using their absolute file paths. When auto-accept is enabled,\n" +
                "you should ensure all the edited files are opened in the IDE if they are not already opened.\n\n" +
                "The tool input is be list of file paths to open in JSON format. The tool output is JSON list of file\n" +
                "paths that were successfully opened (this means input file paths that are not in the out list were not\n" +
                "found).",
            schema(listOf("file_paths"), "file_paths" to "array"),
        ),
        tool(
            "get_all_opened_file_paths",
            "Gets a list of the absolute file paths that are currently open (usually as tabs) in the IDE. Returns \n" +
                "a list of absolute file paths separated by newline symbol.",
            schema(null),
        ),
        tool(
            "reformat_file",
            "Reformats the specified file (entire file) in the IDE given an absolute file path.",
            schema(listOf("file_path"), "file_path" to "string"),
        ),
        tool("getDiagnostics", "Gets diagnostic info.", schema(emptyList(), "uri" to "string")),
        tool(
            "resolve_diff",
            "Answers a diff opened by openDiff as if the user clicked Accept or Reject in the IDE. Its openDiff call " +
                "then answers FILE_SAVED with the contents including edits made in the IDE, or DIFF_REJECTED.",
            schema(listOf("tab_name", "verdict"), "tab_name" to "string", "verdict" to "string"),
        ),
    ).associateBy { it.get("name").asString }
}

/**
 * Tool results.
 */
object MCP {
    fun ok(text: String): JsonObject = McpConnection.toolResult(false, text)

    fun error(text: String): JsonObject = McpConnection.toolResult(true, text)
}
