package com.timconkling.pitim

import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.testFramework.junit5.TestApplication
import com.intellij.testFramework.junit5.fixture.fileEditorManagerFixture
import com.intellij.testFramework.junit5.fixture.projectFixture
import com.intellij.testFramework.junit5.fixture.tempPathFixture
import com.intellij.testFramework.runInEdtAndGet
import com.intellij.testFramework.runInEdtAndWait
import org.junit.jupiter.api.Test
import java.nio.file.Files
import kotlin.test.assertEquals

/** Clickable file references in an agent's terminal output. */
@TestApplication
class FileLinkFilterTest {
    private val projectDirFixture = tempPathFixture()
    private val projectDir by projectDirFixture
    private val projectFixture = projectFixture(projectDirFixture, openAfterCreation = true)
    private val project by projectFixture
    private val editorsFixture = projectFixture.fileEditorManagerFixture()
    private val editors by editorsFixture

    /** A path links if the file exists. A tool call always links, since it may be about to create the file. */
    @Test
    fun `existing paths and tool calls become links`() {
        createFile("src/Main.kt", "")

        assertEquals(listOf("src/Main.kt"), linksIn("  see src/Main.kt for details"))
        assertEquals(listOf("notes.md"), linksIn("⏺ Write(notes.md)"))
        assertEquals(emptyList(), linksIn("bump and/or remove version 1.5.2"))
    }

    /** File names may have several dots, and every path on a line links. Text that isn't an existing file doesn't. */
    @Test
    fun `every existing path on a line becomes a link`() {
        createFile("index.test.ts", "")
        createFile("src/app.test.ts", "")
        createFile(".github/workflows/ci.yml", "")

        assertEquals(
            listOf("index.test.ts", "src/app.test.ts", ".github/workflows/ci.yml"),
            linksIn("index.test.ts src/app.test.ts:10 .github/workflows/ci.yml:5-7"),
        )
        assertEquals(emptyList(), linksIn("missing.test.ts src/missing.ts:10 src https://example.com/index.test.ts 10:30 e.g. ./"))
    }

    /** `10-20` after a path is a line range. */
    @Test
    fun `clicking a link with a line range selects those lines`() {
        createFile("lines.txt", "one\ntwo\nthree\nfour\n")

        val link = applyFilter("lines.txt:2-3").single()
        runInEdtAndWait { link.hyperlinkInfo!!.navigate(project) }

        waitUntil("text to be selected") { selectedText() != null }
        assertEquals("two\nthree", selectedText())
    }

    /** The number after a path with several dots is a line, not part of the file name. */
    @Test
    fun `clicking a link with a line number selects that line`() {
        createFile("src/app.test.ts", "one\ntwo\nthree\n")

        val link = applyFilter("src/app.test.ts:2").single()
        runInEdtAndWait { link.hyperlinkInfo!!.navigate(project) }

        waitUntil("text to be selected") { selectedText() != null }
        assertEquals("two", selectedText())
    }

    private fun createFile(name: String, contents: String) {
        val path = projectDir.resolve(name)
        Files.createDirectories(path.parent)
        Files.writeString(path, contents)
        LocalFileSystem.getInstance().refreshAndFindFileByNioFile(path)
    }

    /** Filters [line] as the last line of a longer terminal output. */
    private fun applyFilter(line: String) =
        FileLinkFilter(project).applyFilter(line, PRECEDING_OUTPUT.length + line.length)?.resultItems.orEmpty()

    private fun linksIn(line: String): List<String> =
        applyFilter(line).map { (PRECEDING_OUTPUT + line).substring(it.highlightStartOffset, it.highlightEndOffset) }

    private fun selectedText(): String? = runInEdtAndGet { editors.selectedTextEditor?.selectionModel?.selectedText }
}

private const val PRECEDING_OUTPUT = "earlier output\n"
