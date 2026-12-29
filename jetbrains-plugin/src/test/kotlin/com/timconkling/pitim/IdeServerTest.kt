package com.timconkling.pitim

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.diff.chains.SimpleDiffRequestChain
import com.intellij.diff.contents.DocumentContent
import com.intellij.diff.editor.ChainDiffVirtualFile
import com.intellij.diff.requests.ContentDiffRequest
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.actionSystem.impl.SimpleDataContext
import com.intellij.openapi.application.runWriteAction
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.command.undo.UndoManager
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.impl.text.TextEditorProvider
import com.intellij.openapi.project.ex.ProjectManagerEx
import com.intellij.openapi.util.Disposer
import com.intellij.testFramework.LightVirtualFile
import com.intellij.testFramework.TestActionEvent
import com.intellij.testFramework.junit5.TestApplication
import com.intellij.testFramework.junit5.fixture.fileEditorManagerFixture
import com.intellij.testFramework.junit5.fixture.projectFixture
import com.intellij.testFramework.junit5.fixture.tempPathFixture
import com.intellij.testFramework.runInEdtAndGet
import com.intellij.testFramework.runInEdtAndWait
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.io.IOException
import java.net.URI
import java.net.http.HttpClient
import java.net.http.WebSocket
import java.net.http.WebSocketHandshakeException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Drives a project window's servers the way pi and Claude Code do: over their WebSockets. */
@TestApplication
class IdeServerTest {
    private val projectDirFixture = tempPathFixture()
    private val projectDir by projectDirFixture
    private val projectFixture = projectFixture(projectDirFixture, openAfterCreation = true)
    private val project by projectFixture

    // The default editor manager in tests can only open text files, not diffs.
    private val editorsFixture = projectFixture.fileEditorManagerFixture()
    private val editors by editorsFixture

    private lateinit var server: IdeServer
    private lateinit var pi: TestClient

    @BeforeEach
    fun connect() {
        server = IdeServer.getInstance(project)
        server.start()
        pi = TestClient(server, Flavor.PI)
    }

    @AfterEach
    fun disconnect() = pi.close()

    /** Accepting returns the right side as the user left it. The text is long enough to need large WebSocket frames. */
    @Test
    fun `accepting a diff returns the contents edited in the IDE`() {
        val file = createFile("accepted.txt", "old\n")
        val proposal = "proposed line\n".repeat(10_000)

        val verdict = pi.openDiff(file, proposal, "tab")
        val rightSide = (waitForDiff("tab").contents[1] as DocumentContent).document
        runInEdtAndWait {
            WriteCommandAction.runWriteCommandAction(project) { rightSide.insertString(0, "typed in the IDE\n") }
        }
        assertEquals(listOf("RESOLVED"), pi.call("resolve_diff", "tab_name" to "tab", "verdict" to "accept").await())

        assertEquals(listOf("FILE_SAVED", "typed in the IDE\n$proposal"), verdict.await())
        assertEquals(emptyList(), openTabs())
    }

    /** The user can undo what they typed in the proposal. */
    @Test
    fun `an edit to the proposal can be undone`() {
        pi.openDiff(createFile("undone.txt", "old\n"), "proposed\n", "tab")
        val rightSide = (waitForDiff("tab").contents[1] as DocumentContent).document
        // The tab opens before the diff viewer creates its editors.
        waitUntil("the proposal's editor") { runInEdtAndGet { EditorFactory.getInstance().getEditors(rightSide, project).isNotEmpty() } }

        runInEdtAndWait {
            WriteCommandAction.runWriteCommandAction(project) { rightSide.insertString(0, "typed in the IDE\n") }
            val editor = EditorFactory.getInstance().getEditors(rightSide, project).single()
            val textEditor = TextEditorProvider.getInstance().getTextEditor(editor)
            assertTrue(UndoManager.getInstance(project).isUndoAvailable(textEditor))
            UndoManager.getInstance(project).undo(textEditor)
        }

        assertEquals("proposed\n", rightSide.text)
    }

    /** The left side of a diff is the file as it is on disk, even if the IDE loaded the file before it changed. */
    @Test
    fun `a diff shows contents written to disk outside the IDE`() {
        val file = createFile("changed.txt", "old\n")
        pi.openDiff(file, "first proposal\n", "first")
        waitForDiff("first")
        pi.call("close_tab", "tab_name" to "first").await()

        Files.writeString(file, "written outside the IDE\n")
        pi.openDiff(file, "second proposal\n", "second")

        assertEquals("written outside the IDE\n", (waitForDiff("second").contents[0] as DocumentContent).document.text)
    }

    /** Closing the tab without choosing rejects the change. The file under review doesn't exist yet. */
    @Test
    fun `closing the tab of a new file's diff rejects it`() {
        val verdict = pi.openDiff(projectDir.resolve("new-dir/new.txt"), "text\n", "tab")
        waitForDiff("tab")

        runInEdtAndWait { editors.closeFile(editors.openFiles.single()) }

        assertEquals(listOf("DIFF_REJECTED"), verdict.await())
    }

    /** The IDE moves a tab to another split by closing and reopening it. The diff keeps waiting, with the user's edits. */
    @Test
    fun `a diff whose tab closes and reopens can still be accepted`() {
        val verdict = pi.openDiff(createFile("moved.txt", "old\n"), "proposed\n", "tab")
        val rightSide = (waitForDiff("tab").contents[1] as DocumentContent).document
        runInEdtAndWait {
            WriteCommandAction.runWriteCommandAction(project) { rightSide.insertString(0, "typed in the IDE\n") }
            val tab = editors.openFiles.single()
            editors.closeFile(tab)
            editors.openFile(tab, false)
        }

        // Longer than the wait before a closed tab counts as a rejection.
        assertThrows<TimeoutException> { verdict.get(1, TimeUnit.SECONDS) }
        pi.call("resolve_diff", "tab_name" to "tab", "verdict" to "accept").await()

        assertEquals(listOf("FILE_SAVED", "typed in the IDE\nproposed\n"), verdict.await())
    }

    /** Only the user rejects a change, so closing the project disconnects the agent without a verdict. */
    @Test
    fun `closing the project disconnects the agent without a verdict`() {
        val verdict = pi.openDiff(createFile("unanswered.txt", "old\n"), "new\n", "tab")
        waitForDiff("tab")

        runInEdtAndWait {
            // `editorsFixture` doesn't close its tabs with the project, and the IDE reports editors left open.
            editors.closeFile(editors.openFiles.single())
            ProjectManagerEx.getInstanceEx().forceCloseProject(project)
        }

        val failure = assertThrows<ExecutionException> { verdict.await() }
        assertEquals("Disconnected", (failure.cause as IOException).message)
    }

    /** Nobody can receive the verdict of a disconnected agent's diff, so its tab closes. */
    @Test
    fun `a diff closes when its agent disconnects`() {
        pi.openDiff(createFile("orphaned.txt", "old\n"), "new\n", "tab")
        waitForDiff("tab")

        pi.close()

        waitUntil("the diff to close") { openTabs().isEmpty() }
    }

    /** A second diff under an open tab's name takes its place. */
    @Test
    fun `reusing a tab name rejects the earlier diff`() {
        val file = createFile("reused.txt", "old\n")
        val first = pi.openDiff(file, "first\n", "tab")
        waitForDiff("tab")

        val second = pi.openDiff(file, "second\n", "tab")

        assertEquals(listOf("DIFF_REJECTED"), first.await())
        assertEquals("second\n", (waitForDiff("tab").contents[1] as DocumentContent).document.text)
        assertFalse(second.isDone)
    }

    /** `close_tab` takes either a diff's tab name or the path of an open file. */
    @Test
    fun `close_tab closes diffs by name and files by path`() {
        val file = createFile("closed.txt", "old\n")
        pi.call("openFile", "filePath" to file.toString()).await()
        val verdict = pi.openDiff(file, "new\n", "tab")
        waitForDiff("tab")

        pi.call("close_tab", "tab_name" to "tab").await()
        assertEquals(listOf("DIFF_REJECTED"), verdict.await())
        assertEquals(listOf("closed.txt"), openTabs())

        pi.call("close_tab", "tab_name" to file.toString()).await()
        assertEquals(emptyList(), openTabs())
    }

    /** Agents on Windows send paths with backslashes. The IDE's paths have forward slashes on every system. */
    @Test
    fun `close_tab closes a file given its path with backslashes`() {
        val file = createFile("backslashes.txt", "text\n")
        pi.call("openFile", "filePath" to file.toString()).await()

        assertEquals(listOf("OK"), pi.call("close_tab", "tab_name" to file.toString().replace('/', '\\')).await())

        assertEquals(emptyList(), openTabs())
    }

    /** The agent reads files from disk, so the new formatting is saved by the time `reformat_file` answers. */
    @Test
    fun `reformat_file saves the file`() {
        val file = createFile("reformatted.xml", "<a><b/></a>\n")

        assertEquals(listOf("OK"), pi.call("reformat_file", "file_path" to file.toString()).await())

        assertEquals("<a>\n    <b/>\n</a>\n", Files.readString(file))
    }

    /** `reformat_file` formats what is on disk, so saving keeps an edit made after the IDE loaded the file. */
    @Test
    fun `reformat_file keeps contents written to disk outside the IDE`() {
        val file = createFile("rewritten.xml", "<a><b/></a>\n")
        pi.call("openFile", "filePath" to file.toString()).await()
        Files.writeString(file, "<a><written-outside/></a>\n")

        assertEquals(listOf("OK"), pi.call("reformat_file", "file_path" to file.toString()).await())

        assertEquals("<a>\n    <written-outside/>\n</a>\n", Files.readString(file))
    }

    /** The IDE doesn't reformat a read-only file, and `reformat_file` tells the agent why. */
    @Test
    fun `reformat_file answers with an error for a read-only file`() {
        val file = createFile("read-only.xml", "<a><b/></a>\n")
        assertTrue(file.toFile().setWritable(false))

        assertEquals(listOf("File is read-only"), pi.call("reformat_file", "file_path" to file.toString()).await())

        assertEquals("<a><b/></a>\n", Files.readString(file))
    }

    /** The IDE hasn't analyzed a file that isn't open, so `getDiagnostics` says so. An empty list would mean no errors. */
    @Test
    fun `getDiagnostics says that a file that isn't open is not analyzed`() {
        val file = createFile("unopened.xml", "<a>\n")

        assertEquals(
            listOf("Not analyzed: the IDE only analyzes files that are visible in an editor"),
            pi.call("getDiagnostics", "uri" to "file://$file").await(),
        )
    }

    /** The IDE doesn't analyze a file whose tab is behind another one, so `getDiagnostics` says so without waiting. */
    @Test
    fun `getDiagnostics says that a file in a background tab is not analyzed`() {
        val file = createFile("background.xml", "<a>\n")
        pi.call("openFile", "filePath" to file.toString()).await()
        pi.call("openFile", "filePath" to createFile("front.xml", "<b/>\n").toString()).await()

        assertEquals(
            listOf("Not analyzed: the IDE only analyzes files that are visible in an editor"),
            pi.call("getDiagnostics", "uri" to "file://$file").await(),
        )
    }

    /** `openFile` selects the requested text, and Claude Code hears about every new selection. */
    @Test
    fun `selecting text in a file sends the selection to Claude Code`() {
        val file = createFile("selected.txt", "one\ntwo three\nfour\n")
        TestClient(server, Flavor.CLAUDE).use { claude ->
            claude.call("openFile", "filePath" to file.toString(), "startText" to "two", "endText" to "fo").await()

            val expected = JsonParser.parseString(
                """
                {
                  "jsonrpc": "2.0",
                  "method": "selection_changed",
                  "params": {
                    "selection": { "start": { "line": 1, "character": 0 }, "end": { "line": 2, "character": 2 } },
                    "text": "two three\nfo",
                    "filePath": "$file"
                  }
                }
                """,
            )
            assertEquals(expected, claude.nextNotification())
        }
    }

    /**
     * In a diff, "Send to Claude Code" mentions the file under review. It leaves out the selected lines, because the
     * proposal's line numbers don't match the file on disk.
     */
    @Test
    fun `sending from a diff mentions the file under review`() {
        val file = createFile("mentioned.txt", "old\n")
        pi.openDiff(file, "proposed\n", "tab")
        val rightSide = (waitForDiff("tab").contents[1] as DocumentContent).document
        waitUntil("the proposal's editor") { runInEdtAndGet { EditorFactory.getInstance().getEditors(rightSide, project).isNotEmpty() } }

        TestClient(server, Flavor.CLAUDE).use { claude ->
            waitUntil("the agent to connect") { server.endpoint(Flavor.CLAUDE)!!.hasClients }
            runInEdtAndWait {
                val editor = EditorFactory.getInstance().getEditors(rightSide, project).single()
                editor.selectionModel.setSelection(0, rightSide.textLength)
                SendToClaudeAction().actionPerformed(createActionEvent(editor))
            }

            val mention = generateSequence { claude.nextNotification() }.first { it.get("method").asString == "at_mentioned" }
            assertEquals(JsonParser.parseString("""{ "filePath": "$file" }"""), mention.get("params"))
        }
    }

    /** Claude Code can only read files on disk, so "Send to Claude Code" is disabled for a file that exists only in memory. */
    @Test
    fun `sending is disabled for an in-memory file`() {
        TestClient(server, Flavor.CLAUDE).use {
            waitUntil("the agent to connect") { server.endpoint(Flavor.CLAUDE)!!.hasClients }
            runInEdtAndWait {
                val document = FileDocumentManager.getInstance().getDocument(LightVirtualFile("memory.txt", "text\n"))!!
                val editor = EditorFactory.getInstance().createEditor(document, project)
                try {
                    val event = createActionEvent(editor)
                    SendToClaudeAction().update(event)
                    assertFalse(event.presentation.isEnabled)
                } finally {
                    EditorFactory.getInstance().releaseEditor(editor)
                }
            }
        }
    }

    /** Messages are sent from the UI thread, so sending returns even if the agent has stopped reading its socket. */
    @Test
    fun `sending to an agent that has stopped reading returns`() {
        // A listener that never calls `request` receives nothing, which leaves the messages in the socket's buffers.
        val neverReads = object : WebSocket.Listener {
            override fun onOpen(webSocket: WebSocket) {}
        }
        val stalled = HttpClient.newHttpClient().newWebSocketBuilder()
            .header(Flavor.CLAUDE.authHeader, TestClient.readAuthToken(server, Flavor.CLAUDE))
            .subprotocols("mcp")
            .buildAsync(URI("ws://127.0.0.1:${server.port(Flavor.CLAUDE)}/"), neverReads)
            .await()
        try {
            waitUntil("the agent to connect") { server.endpoint(Flavor.CLAUDE)!!.hasClients }
            // Far more than the socket's buffers hold.
            val params = JsonObject().apply { addProperty("text", "x".repeat(64 * 1024 * 1024)) }

            CompletableFuture.runAsync { server.notifyClaude("selection_changed", params) }.await()
        } finally {
            stalled.abort()
        }
    }

    /** Any local process can reach the port, so only one that can read the lock file gets in. */
    @Test
    fun `a client with the wrong token is refused`() {
        val failure = assertThrows<ExecutionException> { TestClient(server, Flavor.PI, authToken = "wrong") }

        assertEquals(401, (failure.cause as WebSocketHandshakeException).response.statusCode())
    }

    /**
     * Closing a project disposes its server inside a write action. A server that held its lock while waiting for that
     * write action to end would deadlock the IDE.
     */
    @Test
    fun `a starting server doesn't hold its lock while it waits for a write action`() {
        val starting = IdeServer(project)
        try {
            val started = runInEdtAndGet {
                runWriteAction {
                    val started = CompletableFuture.runAsync { starting.start() }
                    // Reading the port takes the server's lock.
                    CompletableFuture.runAsync {
                        waitUntil("the server to open its port") { starting.port(Flavor.PI) > 0 }
                    }.await()
                    started
                }
            }
            started.await()
            // `start` queues adding the selection listener on the UI thread. Let that run before the server is disposed.
            runInEdtAndWait {}
        } finally {
            Disposer.dispose(starting)
        }
    }

    /** The lock file holds the auth token, so only its owner can read it. */
    @Test
    fun `only the owner can read a lock file`() {
        val lockFile = Flavor.PI.lockDir.resolve("${server.port(Flavor.PI)}.lock")

        assertEquals("rw-------", PosixFilePermissions.toString(Files.getPosixFilePermissions(lockFile)))
    }

    /** An IDE that crashed leaves its lock file behind. Lock files of running IDEs stay. */
    @Test
    fun `starting a server deletes only the lock files of dead processes`() {
        val exited = ProcessBuilder("true").start().also { it.waitFor() }
        val dead = Files.writeString(Flavor.PI.lockDir.resolve("1.lock"), """{"pid": ${exited.pid()}}""")
        val alive = Files.writeString(Flavor.PI.lockDir.resolve("2.lock"), """{"pid": ${ProcessHandle.current().pid()}}""")

        Endpoint(Flavor.PI, server).close()

        assertFalse(Files.exists(dead))
        assertTrue(Files.deleteIfExists(alive))
    }

    private fun createFile(name: String, contents: String): Path = Files.writeString(projectDir.resolve(name), contents)

    /** Returns the event of an action invoked in [editor]. */
    private fun createActionEvent(editor: Editor): AnActionEvent = TestActionEvent.createTestEvent(
        SimpleDataContext.builder().add(CommonDataKeys.PROJECT, project).add(CommonDataKeys.EDITOR, editor).build(),
    )

    private fun openTabs(): List<String> = runInEdtAndGet { editors.openFiles.map { it.name } }

    /** Waits until the diff named [tabName] is open and returns what it shows. */
    private fun waitForDiff(tabName: String): ContentDiffRequest {
        waitUntil("the diff $tabName to open") { tabName in openTabs() }
        val tab = runInEdtAndGet { editors.openFiles.single { it.name == tabName } }
        return ((tab as ChainDiffVirtualFile).chain as SimpleDiffRequestChain).requests.single().let {
            (it as SimpleDiffRequestChain.DiffRequestProducerWrapper).request as ContentDiffRequest
        }
    }
}
