# PiJetBrainsDiff

Shows every `edit` and `write` that pi proposes in a JetBrains IDE's diff viewer, and applies it only when you accept.

## Use

```
pi -e ~/export/PiJetBrainsDiff
```

or add the directory to `extensions` in `~/.pi/agent/settings.json`. `/ide-diff` reports which IDE window is in use; `/ide-diff off` and `/ide-diff on` toggle review for the session.

Without an IDE window whose project holds the file, edits are written directly, as they would be without the extension.

## How it works

The extension replaces pi's `edit` and `write` tools with the built-in ones plus custom file operations. The built-in tool computes the new file contents; the custom `writeFile` sends them to the IDE and waits:

- **Accept**: writes the contents the IDE returns, including your edits in the diff. If you edited, the tool result tells the model, with a patch from its proposal to what is on disk.
- **Reject, or close the tab**: the tool fails with "The user rejected this change", and the file is unchanged.
- **Esc in pi**: closes the diff tab.

A `write` to a new file creates its directories only after you accept.

## IDE protocol

The IDE plugin runs an MCP server over WebSocket, the protocol of the Claude Code JetBrains plugin (`claude-code-jetbrains-plugin` 0.1.17-beta):

- **Discovery.** Each project window writes `<lockDir>/<port>.lock`: `{ workspaceFolders, pid, ideName, transport: "ws", authToken }`. The plugin sets an env var holding the port in every terminal it opens. The extension uses the window named by that env var when its workspace holds the file, else the window with the most specific workspace folder holding it.

  | Plugin | Lock dir | Port env var | Auth header |
  |---|---|---|---|
  | pi (`jetbrains-plugin/`) | `~/.pi/ide` | `PI_IDE_PORT` | `X-Pi-Ide-Authorization` |
  | Claude Code | `~/.claude/ide` | `CLAUDE_CODE_SSE_PORT` | `X-Claude-Code-Ide-Authorization` |

- **Connection.** `ws://127.0.0.1:<port>/`, subprotocol `mcp`, auth header carrying `authToken`. Then MCP `initialize` and `notifications/initialized`. The server sends `ping` requests while a diff waits and gives up on a client that doesn't answer them.
- **`openDiff`** `{ old_file_path, new_file_path, new_file_contents, tab_name }` blocks until the user decides:
  - accept: `content: [{ text: "FILE_SAVED" }, { text: <final contents> }]`
  - reject or tab closed: `content: [{ text: "DIFF_REJECTED" }]`

  The plugin never writes the file. `new_file_contents` must use LF line breaks and carry no BOM: an IntelliJ document refuses `\r` ("Wrong line separators"). The extension restores the file's BOM and CRLF endings when it writes.
- **`close_tab`** `{ tab_name }` closes a diff.

The Claude Code plugin also offers `openFile`, `open_files`, `get_all_opened_file_paths`, `reformat_file` and `getDiagnostics`.

## Focus: what the pi plugin must do differently

The Claude Code plugin opens each diff with `DiffManagerEx.showDiffBuiltin` and then calls `requestFocus()` on a button. Observed in Rider, with pi in the project's terminal:

- The diff takes keyboard focus from the terminal the moment it opens.
- When you are working in another project window, the diff's project window comes to the front, and keystrokes meant for the other window go into the diff's editable pane.

The pi plugin shows each diff at once, looking as it does in the Claude plugin, but never moves keyboard focus and never raises a window:

- **The diff opens as the selected editor tab** in its project's window, so it is visible immediately. It opens with `requestFocus = false`, so the keyboard stays in the terminal or wherever you were typing.
- **A diff for a project window you are not in opens in that window, which stays behind.** The app icon gets a badge (`AppIcon.setTextBadge`) counting pending diffs in unfocused windows: on the macOS dock icon, on the project's taskbar entry elsewhere. The badge clears when that window gains focus or its diffs are resolved.

## The pi plugin

`jetbrains-plugin/` is the IDE side: a Kotlin plugin for any IntelliJ-based IDE from 2026.1 (build 261) on, Rider included. It serves the protocol above with only `openDiff` and `close_tab`, and needs no libraries beyond the platform (its WebSocket server is a small RFC 6455 implementation over a plain socket).

- `PiIdeServer`: one per project window. Listens on a free port on 127.0.0.1, writes `~/.pi/ide/<port>.lock` (mode 600; the project folder, its content roots and their real paths), rewrites it when content roots change, deletes it on close or JVM exit, and deletes lock files of dead IDE processes.
- `McpConnection`: JSON-RPC over one WebSocket. Pings the client every 10 s while a diff waits and drops it after 35 s of silence; a dropped or closed client's diffs close.
- `DiffReviews`: opens each diff as a `ChainDiffVirtualFile` with `FileEditorManager.openFile(file, focusEditor = false)`. Left: the file as the IDE has it (empty for a new file), read-only. Right: the proposal, editable. Accept and Reject sit in the diff toolbar and in a one-row panel under the diff. A second `openDiff` with a tab name already open replaces that diff, which answers `DIFF_REJECTED`.
- `PendingBadge`: the badge. `AppIcon.setErrorBadge` does nothing while any window of the IDE is active, so on macOS it sets the dock badge through `java.awt.Taskbar`, elsewhere it calls `AppIcon`'s per-frame `_setTextBadge` by reflection.
- `PiTerminalCustomizer`: a `ShellExecOptionsCustomizer` (optional dependency on the terminal plugin) that sets `PI_IDE_PORT`.

Build with `./gradlew buildPlugin` in `jetbrains-plugin/` (needs a JDK 21+, e.g. `JAVA_HOME=/Applications/Rider.app/Contents/jbr/Contents/Home`). The plugin is `jetbrains-plugin/build/distributions/pi-jetbrains-diff-0.1.0.zip`; install it with Settings | Plugins | ⚙ | Install Plugin from Disk. `./gradlew runLocalIde -PlocalIde=/Applications/Rider.app -PopenProject=<dir>` runs it in a sandboxed copy of an installed IDE.

## Development

- `probe.mjs` talks to the Claude Code plugin: `node probe.mjs list` lists the IDE's tools; `node probe.mjs diff <file> <contents>` opens one diff and prints the answer.
- `harness.ts`: `node harness.ts` drives the overridden tools against the live IDE through three manual cases (CRLF+BOM edit, new file, closed tab).
- `npx tsc -p .` type-checks. `node_modules/@earendil-works/pi-coding-agent` must link to a pi install for that and for the harness.
