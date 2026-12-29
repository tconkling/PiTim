# PiTim

Personal [pi](https://github.com/earendil-works/pi) extensions. They show the edits that pi proposes in a JetBrains IDE's diff viewer, or in the terminal without one, and add modes and permission rules.

There are two parts: a pi package (`extension/`) and an IDE plugin (`jetbrains-plugin/`). The package holds two extensions, which work alone or together:

- **Edit review** (`edit-review.ts`) shows each change and waits for your answer.
- **Modes** (`modes.ts`) adds auto, manual and plan mode on Shift+Tab, and applies your permission rules.

The IDE plugin also serves Claude Code, as a replacement for the Claude Code JetBrains plugin that leaves keyboard focus alone.

## Install the plugin

The plugin is called PiTim Diff Review. It runs in any IntelliJ-based IDE from 2026.1 on, such as Rider, IDEA, PyCharm and WebStorm.

1. In Settings | Plugins | ⚙ | Manage Plugin Repositories, add `https://github.com/tconkling/PiTim/releases/latest/download/updatePlugins.xml`.
2. Search for PiTim Diff Review in the Marketplace tab, install it, and restart the IDE.

The IDE then offers new versions like any other plugin's updates.

To build it yourself instead, run `./gradlew buildPlugin` in `jetbrains-plugin/`. This needs JDK 21 or later, for example `JAVA_HOME=/Applications/Rider.app/Contents/jbr/Contents/Home`. Install the zip from `jetbrains-plugin/build/distributions/` with Settings | Plugins | ⚙ | Install Plugin from Disk, then restart the IDE.

To use it with Claude Code, disable the Claude Code [Beta] plugin. While that plugin is enabled, this one serves only pi.

Open a new terminal tab after installing. Terminals opened earlier don't have the environment variables that select their own window.

## Use with pi

Install the package from GitHub:

```
pi install git:github.com/tconkling/PiTim
```

This adds the package to `packages` in `~/.pi/agent/settings.json`. If you copy that file to another machine, pi installs the package there the next time it starts. `pi update --extensions` updates it.

To work on the extensions, use a local checkout instead. Run `npm install` in it once, then start pi with `pi -e path/to/PiTim` or add the directory to `packages` in `~/.pi/agent/settings.json`.

### Turn one extension off

Run `pi config` and disable `edit-review.ts` or `modes.ts`. You can also edit `~/.pi/agent/settings.json` and exclude the file in the package's entry. For a local checkout, `source` is its path:

```json
{ "packages": [{ "source": "git:github.com/tconkling/PiTim", "extensions": ["!extension/modes.ts"] }] }
```

The same entry in a project's `.pi/settings.json` turns the extension off only in that project. This works if your own settings list the package in `packages`, not in `extensions`.

Without the modes, no permission rules apply, and every edit is reviewed until you turn review off, with `/ide-diff off` or the second answer to a diff. That lasts for the session. Without edit review, manual mode asks about each edit without showing a diff in the IDE.

### Modes

Shift+Tab cycles through three modes, shown in the footer. A session starts in manual mode, or in plan mode if you resume or reload it in plan mode.

- **auto**: everything runs without asking, except what your deny and ask rules match and edits to files that control permissions.
- **manual**: each edit is reviewed, in the IDE or in the terminal. Bash commands and other tools ask first, unless they're known to be read-only or an allow rule matches.
- **plan**: read-only. `edit` and `write` are blocked. Bash commands and other tools that aren't known to be read-only ask first, whatever your allow rules say.

The files that control permissions are the rule files listed below, pi's `settings.json` files, and the code of these extensions. If you work on the extensions, edits to them ask in auto mode too. To avoid that, turn the modes off in the checkout.

Without a terminal UI (such as `pi -p`), nobody can answer. Calls that an ask rule matches and edits to files that control permissions are blocked. If you have any deny or ask rules for `Bash`, so is a command that can't be checked, such as one with `$(...)` or `> file`. Other calls run.

When a plan is ready, the model calls the `exit_plan` tool. The plan appears in the transcript, and pi asks whether to carry it out in auto or manual mode. You can also type what to change: Enter sends that and stays in plan mode, and Shift+Tab approves the plan with it. Esc stops the turn and stays in plan mode.

Pi reserves Shift+Tab for cycling the thinking level, and skips the modes extension's shortcut until you move that in `~/.pi/agent/keybindings.json`:

```json
{ "app.thinking.cycle": "alt+t" }
```

### Permission rules

The rules come from two files:

- `~/.pi/agent/permissions.json` applies everywhere.
- `.pi/permissions.json` at the root of a git repository applies in that repository. In a worktree, it's the file of the main checkout.

Each file has up to three lists:

```json
{
  "allow": ["Bash(npm test *)"],
  "ask": ["Bash(git push *)"],
  "deny": ["Read(.env)"]
}
```

Rules from both files apply together. Deny rules come first, then ask rules, then allow rules, so a repository can't lift a general deny or ask rule. A change to these files applies right away.

Keep the repository's file out of git, for example by adding `.pi/permissions.json` to your global gitignore. If git tracks the file, its allow rules are ignored, because a cloned repository could otherwise allow its own commands. Its deny and ask rules still apply.

The rules use [Claude Code's syntax](https://code.claude.com/docs/en/permissions), but Claude Code's own files aren't read.

| Rule | Matches |
|---|---|
| `Bash(npm test)`, `Bash(npm test *)`, `Bash` | That exact command, the command with any arguments, every command |
| `Read(.env)`, `Edit(src/**)` | Files, by gitignore pattern. Only in deny and ask rules. |
| `mcp__github__get_issue`, `mcp__github` | One MCP tool, every tool of a server |

Paths start from the root of the repository, or of the worktree, wherever in it you start pi. Outside a repository, they start from the directory you start pi in. `.env` and `src/**` match at any depth, and `/src/**` matches only at the root. `~/path` starts from your home directory, and `//path` is an absolute path.

In a gitignore pattern, `[slug]` stands for one of the letters in it. To match a folder called `[slug]`, write `\[slug\]`, with each backslash doubled in JSON: `"Edit(app/\\[slug\\]/**)"`.

Each command of a line such as `npm test && git push` is checked by itself. A command that can't be checked, such as one with `$(...)` or `> file`, asks in manual mode. If you have any deny or ask rules for `Bash`, it asks in auto mode too.

In manual mode, two answers save the rules they show. "Yes, and don't ask again in" with the repository's name adds them to the repository's file, and "in any repo" adds them to the general file. The first one isn't offered outside a repository, or if git tracks the repository's file.

These parts of Claude Code's syntax aren't supported: rules for parameters, such as `Bash(run_in_background:true)`, paths that start with `!`, and rules for tools that pi doesn't have. Pi shows a warning for each deny or ask rule that has no effect.

**The rules prevent mistakes. They aren't a security boundary.** They match the text of a command, so `Bash(rm *)` doesn't stop `sh -c 'rm a'`, `/bin/rm a` or `xargs -0 rm`, and a rule for `Edit` doesn't stop a command from writing the file. A rule for `Read` doesn't stop a command such as `rg` from showing the file's contents, and neither does it stop pi's `grep` tool when it searches the directory around the file. To limit what pi can do, [run it in a container or sandbox](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/containerization.md).

### Edit review

`/ide-diff` reports whether edits are reviewed and which IDE window is in use. `/ide-diff off` and `/ide-diff on` switch to auto and manual mode.

Answer a diff in the IDE or in pi's prompt, whichever is closer. In pi, 1 accepts, 2 or Shift+Tab accepts this and every other open diff and switches to auto mode, and 3 or Esc rejects and stops the turn so you can say what to do instead.

When no IDE window's project holds the file, or the IDE can't be reached, pi asks the same question in the terminal, below the change in the transcript. Without a terminal UI (such as `pi -p`), those edits are written directly.

In the transcript, a `write` that replaces a file's contents shows a diff. A new file shows its first lines, and Ctrl+O expands them, also while pi asks.

## How it works

Edit review replaces pi's `edit` and `write` tools with the built-in ones plus custom file operations. The built-in tool computes the new file contents; the custom `writeFile` sends them to the IDE and waits:

- **Accept**, in either place: writes the contents the IDE returns, including your edits in the diff. If you edited, the tool result includes a patch from the model's proposal to what you accepted.
- **Accept, after the file changed on disk during the review**: applies the accepted change to the file's current contents and tells the model that the file changed. If both changes touch the same or adjacent lines, the tool fails, the file keeps what is on disk, and the error includes the change you accepted so the model can propose it again.
- **Reject, or close the tab**: the tool fails with "The user rejected this change", and the file is unchanged.
- **The IDE goes away while a diff waits**: the prompt in pi stays open, and only your answer there writes the change. If you had already accepted in pi and the IDE hadn't returned your edits yet, the tool fails, the file is unchanged, and the model is told to propose the change again. Without a terminal UI the tool fails and the file is unchanged.

A `write` to a new file creates its directories only after you accept.

## IDE protocol

The IDE plugin runs an MCP server over WebSocket, the protocol of the Claude Code JetBrains plugin (`claude-code-jetbrains-plugin` 0.1.17-beta):

- **Discovery.** Each project window runs one server for pi and one for Claude Code. Each server writes `<lockDir>/<port>.lock`: `{ workspaceFolders, pid, ideName, transport: "ws", authToken }`. The plugin sets an env var holding the port in every terminal it opens. The extension uses the window named by that env var when its workspace holds the file, else the window with the most specific workspace folder holding it.

  | Client | Lock dir | Port env var | Auth header |
  |---|---|---|---|
  | pi | `~/.pi/ide` | `PI_IDE_PORT` | `X-Pi-Ide-Authorization` |
  | Claude Code | `~/.claude/ide` | `CLAUDE_CODE_SSE_PORT` | `X-Claude-Code-Ide-Authorization` |

- **Connection.** `ws://127.0.0.1:<port>/`, subprotocol `mcp`, auth header carrying `authToken`. Then MCP `initialize` and `notifications/initialized`. The server sends `ping` requests while a diff waits and gives up on a client that doesn't answer them.
- **`openDiff`** `{ old_file_path, new_file_path, new_file_contents, tab_name }` blocks until the user decides:
  - accept: `content: [{ text: "FILE_SAVED" }, { text: <final contents> }]`
  - reject or tab closed: `content: [{ text: "DIFF_REJECTED" }]`

  The plugin never writes the file. `new_file_contents` must use LF line breaks and carry no BOM: an IntelliJ document refuses `\r` ("Wrong line separators"). The extension restores the file's BOM and each line's own line break when it writes.
- **`close_tab`** `{ tab_name }` closes a diff, or an open file given its path.
- **`resolve_diff`** `{ tab_name, verdict }` accepts or rejects a diff as its buttons do. Only pi's server has it.
- **`openFile`, `open_files`, `get_all_opened_file_paths`, `reformat_file`, `getDiagnostics`** work as in the Claude Code plugin, with these differences. Opening a file never takes focus, even with `makeFrontmost`. `reformat_file` saves the file, and answers with an error if the file is read-only. `getDiagnostics` says at once when a file isn't visible in an editor, because the IDE doesn't analyze it.
- **Notifications to Claude Code**: `selection_changed` when the selection or the selected editor changes, and `at_mentioned` from the Send to Claude Code action (Ctrl+Alt+K; Cmd+Option+K on macOS). In a diff, the action mentions the file under review without line numbers, because the proposal's lines don't match the file on disk. It is disabled for anything else that isn't a file on disk.

## Focus

The Claude Code plugin opens each diff with `DiffManagerEx.showDiffBuiltin` and then calls `requestFocus()` on a button. Observed in Rider, with pi in the project's terminal:

- The diff takes keyboard focus from the terminal the moment it opens.
- When you are working in another project window, the diff's project window comes to the front, and keystrokes meant for the other window go into the diff's editable pane.

This plugin shows each diff at once, but never takes keyboard focus for it and never raises a window:

- **The diff opens as the selected editor tab** in its project's window, so it is visible immediately. It opens with `requestFocus = false`, so the keyboard stays in the terminal or wherever you were typing.
- **A diff for a project window you are not in opens in that window, which stays behind.** The app icon gets a badge counting pending diffs in unfocused windows: on the macOS dock icon, on the project's taskbar entry elsewhere. The badge clears when that window gains focus or its diffs are resolved.
- **Accept and Reject don't take focus when clicked.** If you clicked into the diff to edit it, focus goes back to where it was before, usually the terminal, when the diff closes.

## Plugin structure

The plugin needs no libraries beyond the platform. Its WebSocket server is a small RFC 6455 implementation over a plain socket.

- `IdeServer`: one per project window. Holds an `Endpoint` for each `Flavor` (pi and Claude Code) and rewrites their lock files when content roots change.
- `Endpoint`: listens on a free port on 127.0.0.1. Writes its lock file (mode 600; the project folder, its content roots and their real paths), deletes it on close or JVM exit, and deletes lock files of dead IDE processes.
- `McpConnection`: JSON-RPC over one WebSocket. Pings the client every 10 s while a diff waits and drops it after 35 s of silence; a dropped or closed client's diffs close.
- `Tools`: every tool except `openDiff`.
- `DiffReviews`: opens each diff as a `ChainDiffVirtualFile` with `FileEditorManager.openFile(file, focusEditor = false)`. Left: the file as the IDE has it (empty for a new file), read-only. Right: the proposal, editable. Accept and Reject sit in the diff toolbar and in a one-row panel under the diff. A second `openDiff` with a tab name already open replaces that diff, which answers `DIFF_REJECTED`.
- `PendingBadge`: the badge. `AppIcon.setErrorBadge` does nothing while any window of the IDE is active, so on macOS it sets the dock badge through `java.awt.Taskbar`, elsewhere it calls `AppIcon`'s per-frame `_setTextBadge` by reflection.
- `PiTerminalCustomizer`: a `ShellExecOptionsCustomizer` (optional dependency on the terminal plugin) that sets the port variables. For Claude Code it also sets `ENABLE_IDE_INTEGRATION`, and `CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL` to keep Claude Code from installing its own plugin.
- `SelectionNotifier` and `SendToClaudeAction`: the notifications to Claude Code.
- `FileLinkFilter`: makes file references in terminal output clickable, such as `Write(notes.md)` and `src/Main.kt:10-20`.

## Development

- `npm test` type-checks the extensions and tests them against a mock pi and a mock IDE.
- `./gradlew test` in `jetbrains-plugin/` tests the plugin in a headless IDE. GitHub Actions runs these tests on every push. Focus, window order and the badge need a real desktop, so check those by hand.
- `./gradlew verifyPlugin -PverifyIdes=/Applications/Rider.app,/Applications/WebStorm.app` in `jetbrains-plugin/` checks that the platform classes and methods the plugin uses exist in those IDEs, and in the one it compiles against. Run it before a release, with every IDE you have installed.
- `./gradlew runLocalIde -PlocalIde=/Applications/Rider.app -PopenProject=<dir>` in `jetbrains-plugin/` runs the plugin in a sandboxed copy of an installed IDE.
- `probe.mjs` connects to the first server in `~/.claude/ide`: `node probe.mjs list` lists the IDE's tools; `node probe.mjs diff <file> <contents>` opens one diff and prints the answer.

### Release the plugin

1. Change `pluginVersion` in `jetbrains-plugin/gradle.properties`, run `verifyPlugin`, and commit.
2. Push the commit, then push a tag with the same version, such as `plugin-v0.1.0`.

The `release-plugin.yml` workflow tests and builds the plugin, then publishes a GitHub release with the zip and `updatePlugins.xml`. It fails if the tag and `pluginVersion` differ.

IDEs read `updatePlugins.xml` from the repository's latest release. If you publish a release of anything else in this repository, don't mark it as the latest, or IDEs won't find the plugin.

## License

MIT. See `LICENSE`.
