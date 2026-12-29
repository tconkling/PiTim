package com.timconkling.pitim

import com.intellij.execution.filters.ConsoleFilterProvider
import com.intellij.execution.filters.Filter
import com.intellij.execution.filters.HyperlinkInfo
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.io.FileUtil
import com.intellij.openapi.vfs.LocalFileSystem
import java.nio.file.InvalidPathException
import java.nio.file.Path

/**
 * Makes the file references in agent output in the terminal clickable, as the Claude Code plugin does: tool calls like
 * `Write(notes.md)` or `Update(src/Foo.cs)`, and paths like `Main.kt:10-20`, which open the file with those lines
 * selected. Relative paths resolve against the project folder. A tool call links even before the file exists, as it
 * may be about to; a bare path links only to a file the IDE knows.
 */
class FileLinkFilterProvider : ConsoleFilterProvider {
    override fun getDefaultFilters(project: Project): Array<Filter> = arrayOf(FileLinkFilter(project))
}

class FileLinkFilter(private val project: Project) : Filter {
    override fun applyFilter(line: String, entireLength: Int): Filter.Result? {
        val base = project.basePath?.let { Path.of(it) } ?: return null
        val lineStart = entireLength - line.length
        val toolCalls = links(line, TOOL_CALL, lineStart, base, mustExist = false)
        val items = toolCalls.ifEmpty { links(line, FILE_PATH, lineStart, base, mustExist = true) }
        return if (items.isEmpty()) null else Filter.Result(items)
    }

    private fun links(line: String, pattern: Regex, lineStart: Int, base: Path, mustExist: Boolean): List<Filter.ResultItem> =
        pattern.findAll(line).mapNotNull { match ->
            val group = match.groups[1] ?: return@mapNotNull null
            val absolute = try {
                base.resolve(group.value.trim()).normalize().toString()
            } catch (_: InvalidPathException) {
                return@mapNotNull null
            }
            if (mustExist && LocalFileSystem.getInstance().findFileByPathIfCached(FileUtil.toSystemIndependentName(absolute))?.isDirectory != false) {
                return@mapNotNull null
            }
            val first = match.groups.getOrNull(2)?.value?.toIntOrNull()
            val last = match.groups.getOrNull(3)?.value?.toIntOrNull() ?: first
            Filter.ResultItem(lineStart + group.range.first, lineStart + group.range.last + 1, FileLink(absolute, first, last))
        }.toList()

    private fun <T> List<T>.getOrNull(index: Int): T? = if (index in indices) this[index] else null

    private fun kotlin.text.MatchGroupCollection.getOrNull(index: Int) = if (index < size) this[index] else null

    companion object {
        private val TOOL_CALL = Regex(
            "(?:Read|Write|Edit|Bash|Search|Fetch|Web Search|LSP|Edit Notebook|BashOutput|AgentOutputTool|ReadMcpResource|Update|Create)" +
                "\\(([^\\s)]+(?:\\.[a-zA-Z0-9]+)?)\\)",
        )

        // A whole word with a dot or slash in it, without colons except after a Windows drive letter, then an
        // optional `:line` or `:first-last`. The possessive `++` keeps matching fast on very long lines.
        private val FILE_PATH = Regex(
            "(?<!\\S)(?=\\S*[./])((?:[a-zA-Z]:(?=[/\\\\]))?[^\\s():]++)(?::(\\d+)(?:-(\\d+))?)?(?!\\S)",
        )
    }
}

/**
 * Opens a file, refreshing it first as the agent may just have written it, and selects lines `first`..`last`
 * (1-based) when given.
 */
private class FileLink(private val path: String, private val first: Int?, private val last: Int?) : HyperlinkInfo {
    override fun navigate(project: Project) {
        ApplicationManager.getApplication().executeOnPooledThread {
            val file = LocalFileSystem.getInstance().refreshAndFindFileByPath(FileUtil.toSystemIndependentName(path)) ?: return@executeOnPooledThread
            ApplicationManager.getApplication().invokeLater({
                if (!file.isValid || file.isDirectory) return@invokeLater
                val line = ((first ?: 1) - 1).coerceAtLeast(0)
                val editor = com.intellij.openapi.fileEditor.FileEditorManager.getInstance(project)
                    .openTextEditor(OpenFileDescriptor(project, file, line, 0), true) ?: return@invokeLater
                if (first != null) {
                    val document = editor.document
                    val from = line.coerceIn(0, maxOf(document.lineCount - 1, 0))
                    val to = ((last ?: first) - 1).coerceIn(from, maxOf(document.lineCount - 1, 0))
                    if (document.lineCount > 0) {
                        editor.selectionModel.setSelection(document.getLineStartOffset(from), document.getLineEndOffset(to))
                    }
                }
            }, project.disposed)
        }
    }
}
