# Plan: separate the modes from the diff review, then add permission rules

## Goal

One repo holds two pi extensions that work alone or together:

- **Edit review** shows each `edit` and `write` in the JetBrains diff viewer, or in the terminal without one.
- **Modes and permissions** holds the Shift+Tab modes, plan mode, and permission rules read from the extension's own files.

A user can turn off the second one and use another package's modes without losing the diff review.

## How to work on this

- Work on `main` in the existing checkout. Don't create a worktree.
- Commit when a checkbox below is done and the tests pass, if the user has allowed commits in the session. Otherwise stop there and suggest a commit message. Never push unless the user asks.
- Tick a box as soon as its step is verified, in the same commit.
- Each step includes its own tests. Run them with `npm test`.
- Auto mode is fine for every step, including changes to the code that decides whether a call may run. The user will say if that changes.
- Before the first edit of each stage, read the code it touches. This plan describes the design, and the code may have moved on.

## Design

### Two extensions

`package.json` lists both under `pi.extensions`. Pi loads each extension with its own copy of every module, so they can't share variables. They can import the same stateless code, such as the prompt, and they talk through `pi.events`.

The extensions send each other three events. A handler sets fields on the event object before its first `await`, so the sender can read them as soon as `emit` returns.

Edit review sends two of them:

| Event | Sent when | What the modes extension sets |
|---|---|---|
| Is review needed? | An edit is about to be written. The event carries the file's path. | `false` if the decision function returns allow for this edit, otherwise `true`. The mode can change to plan after the edit passed the `tool_call` handler, and such an edit is reviewed. |
| Turn review on or off | The user picks "Yes, and switch to auto mode", or runs `/ide-diff on` or `off` | That it handled the request, after switching to manual or auto mode |

The modes extension sends the third, "Is edit review running?", when an edit needs a prompt. Edit review sets a field to say that it's running, and then asks about the edit itself. If nothing sets the field, the user has turned edit review off, and the modes extension asks.

If nothing handles edit review's events, it uses its own on/off switch, which starts on. Without the modes extension, the second answer in the edit prompt says that it turns review off for the session.

### Deciding whether a call may run

One function takes a tool call, the mode and the rules, and returns allow, ask or deny. It has no side effects and doesn't use pi's API, which keeps it easy to review and test.

For `edit` and `write`, the first matching line decides:

1. A deny rule matches: deny, in every mode.
2. Plan mode: deny.
3. The file controls permissions (the two rule files, pi's settings, or this extension's own code where pi loads it from): ask, even in auto mode.
4. An ask rule matches: ask, even in auto mode.
5. Auto mode: allow.
6. Manual mode: ask. Allow rules don't skip the review.

For every other call, the first matching line decides:

1. A deny rule matches: deny, in every mode.
2. An ask rule matches: ask, in every mode.
3. Plan mode: calls known to be read-only are allowed, and everything else asks. Allow rules don't count here, because a rule such as `Bash(rm:*)` would let plan mode change files.
4. Auto mode: allow.
5. Manual mode: calls known to be read-only are allowed, calls that match an allow rule are allowed, and everything else asks.

Details:

- Each edit gets one prompt. If edit review is running, the `tool_call` handler lets an edit through when the function returns ask, and edit review shows the diff. If edit review isn't running, the `tool_call` handler asks. The handler and the "Is review needed?" event use the same function.
- `read`, `grep`, `find` and `ls` never ask unless a deny or ask rule matches. Claude Code also asks about reads outside the working directory. This extension doesn't.
- Pi's `tool_search` counts as read-only. It only makes other tools available, and each call to those tools is checked.
- If the check itself throws, the call is blocked.
- Without a terminal UI, nobody can answer. A call is blocked if an ask rule matches it, if it edits a protected file, or if it's a command that can't be checked against the deny and ask rules for `Bash`. In plan mode, every call that would ask is blocked. Other calls run, as they do in pi without this extension.

### Rules

The rules use [Claude Code's permission syntax](https://code.claude.com/docs/en/permissions), but they come from the extension's own files. The extension doesn't read or write Claude Code's files.

| File | Applies |
|---|---|
| General: `permissions.json` in pi's agent directory (`~/.pi/agent` by default) | Everywhere |
| Repository: `.pi/permissions.json` at the root of the git repository | In that repository. A worktree uses the file of the main checkout. |

Each file holds up to three lists of rules:

```json
{ "allow": ["Bash(npm test *)"], "ask": ["Bash(git push *)"], "deny": ["Read(.env)"] }
```

- **Both files apply together.** Deny rules come first, then ask rules, then allow rules, whichever file they're in. A repository can add permissions and restrictions, but it can't lift a general deny or ask rule.
- **The repository's file is meant to stay out of git.** If it came with the repository, its allow rules are ignored and the user gets a warning, because a cloned repository could otherwise allow its own commands. Its deny and ask rules still apply, because they only restrict. The file counts as part of the repository if git tracks it under any spelling, if `.pi` is a symlink or a submodule, or if git fails.
- **Outside a repository, only the general file applies.** Without git, nothing shows whether a file in the directory is the user's own.
- **If git fails**, the closest directory at or above the current one that has a `.git` entry counts as the root.
- **The files are read again when they change.** If a file can't be parsed, the user gets a warning and no rules from it apply.

Pi has no file called `permissions.json`, and [the files that make it ask about project trust](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md) don't include this one.

Supported rules:

| Rule | Meaning |
|---|---|
| `Bash`, `Bash(*)` | Every command |
| `Bash(npm test)` | That exact command |
| `Bash(npm test *)`, `Bash(npm test:*)` | `npm test` alone or with arguments |
| `Bash(git log * main)` | `*` matches any text |
| `Read(...)`, `Edit(...)` with a path pattern | `//path` is absolute, and `~/path` is in the home directory. Every other path starts from the root of the repository, in both files, or from the directory pi was started in outside a repository. In a worktree, that's the root of the worktree, because pi changes the files there. `/path` matches only there. A name such as `.env` and a directory such as `src/**` match at any depth. `Edit` rules also cover `write`. A `Read` deny rule also blocks edits to the file. These count only as deny and ask rules, because reads never ask and allow rules don't skip the review of edits. |
| `mcp__server__tool`, `mcp__server__*`, `mcp__server` | One MCP tool, or every tool of a server. Deny and ask rules can also use a wildcard in the server name, such as `mcp__*`. |

Pi replaces every character of an MCP tool name other than letters, digits and `_` with `_`. Rule names are converted the same way before matching, except for `*`.

At startup, the extension warns about deny and ask rules that it can't apply. `Write` rules with a path are among them, because Claude Code ignores them too. That warning says to use `Edit` instead. Path patterns that start with `!` are also among them. Without the exception that such a rule makes, the other rules only get stricter. It ignores unsupported allow rules, which means those calls ask.

Matching shell commands:

- A command line is split at `&&`, `||`, `;`, `|`, `&` and line breaks. An allow rule has to match every part, unless the part is known to be read-only. An exact rule may also match the whole line.
- A deny or ask rule applies if it matches any part.
- `timeout`, `time`, `nice`, `nohup`, `stdbuf`, `command`, `builtin`, `noglob`, and `xargs` without flags are removed before matching, as Claude Code does. `command -v` stays, because it only looks up a command.
- Deny and ask rules match past variable assignments, so `Bash(rm *)` matches `FOO=1 rm a`. Allow rules don't, so `FOO=1 npm test` asks even if `Bash(npm test *)` is allowed. Claude Code makes exceptions for some harmless variables, but its documentation doesn't list them.
- A rule with a wildcard never allows a command that runs another command or deletes files through its arguments, such as `watch` or `find -delete`.
- A command that can't be split safely (command substitution, subshells, loops and `if`, redirections to files) matches allow rules only if a rule equals the whole line. If any deny or ask rule for `Bash` exists, such a command asks in every mode, because the rule can't be ruled out.

Rules match the text of a command. They prevent mistakes, but they aren't a security boundary: `sh -c 'rm a'` doesn't match `Bash(rm *)`. The README has to say this.

### Saving a rule

In manual mode, the prompt for a command can save allow rules, either for this repository or for every repository:

```
1. Yes
2. Yes, and don't ask again in PiJetBrainsDiff for Bash(npm test *)
3. No, and tell pi what to do differently (esc)
4. Yes, and don't ask again in any repo for Bash(npm test *)
```

"No" comes before the answer for every repository, so that the broadest answer is the last one.

- The answer for this repository contains the name of the repository's root directory. It saves to the repository's file. It isn't offered outside a repository, or if the allow rules in that file would be ignored.
- The answer for every repository saves to the general file. It's offered outside a repository too.
- Both answers show the exact rules they save: one for each part of the command that needed approval. The rest of the file stays unchanged. If the file or its directory doesn't exist, it's created.

The rules to save:

- For programs with subcommands, such as `npm`, `git` or `gh`, the rule covers the subcommand: `Bash(npm test *)`. Some subcommands need the word after them too, as in `Bash(npm run build *)` and `Bash(gh pr view *)`.
- For any other program, and for a subcommand that runs another program, such as `docker exec`, the rule is the exact command.
- Neither answer is offered for commands that can't be split safely. The same goes for commands that contain `*`, because the rule would treat it as a wildcard, and for commands behind `xargs` whose rule would be exact, because it wouldn't show the arguments that `xargs` adds.

### Edit review in oh-my-pi

[oh-my-pi](https://github.com/can1357/oh-my-pi) (omp) is a fork of pi. Only edit review gets an omp version, because omp has its own approval modes and plan review.

- omp rejects an extension that imports pi's `pi-tui` package, so the omp version has its own entry point, prompt and rendering. [omp's migration guide](https://github.com/can1357/oh-my-pi/blob/main/docs/extensions.md#migrating-from-pi-tui) lists the replacements.
- Both versions share the review logic and the IDE client. Those files don't import `pi-tui`.
- The omp version uses edit review's own on/off switch. omp reserves Shift+Tab, so its prompt doesn't offer that key.
- `package.json` lists the omp entry point under `omp.extensions`, which omp reads instead of `pi.extensions`.

### Code from other packages

- `pi-plan-and-permissions` 0.1.0 (MIT) has a decision function and rule matching with a similar structure. Read `src/core/policy.ts` and `src/core/rules.ts` before writing ours. Any code adapted from it needs its copyright notice. Don't copy its read-only check: it accepts `env rm -rf x` and `git branch -D main`.
- `@gotgenes/pi-permission-system` and `pi-permission-modes` are useful for test cases and edge cases.
- Don't read or copy code from `@ladbabynpm/picc-permission-modes`. Its `upstream` folder appears to be Claude Code's own source, which isn't open source.

## Steps

### Stage 0: exploration

- [x] Read this plan, the README, and everything in `extension/`. Check the design against pi's documentation for extensions, packages and `ctx.isProjectTrusted()`. Raise anything that doesn't fit before changing code.

### Stage 1: two extensions, same behavior

- [x] Move the prompt (`askInPi` and `Question`) into its own file.
- [x] Move modes, plan mode and `exit_plan` into a second extension, connected through the two events that edit review sends. Put the review logic in its own file without `pi-tui` imports, so that the omp version can share it. Test each extension without the other, and both together.
- [x] Update the README: what each extension does, and how to turn one off. Check in pi that each one loads alone and that both work together.

### Stage 2: the decision function

Nothing calls this code until stage 3.

- [x] Settle the differences from Claude Code's rules with the user, and update the design.
- [x] Split command lines into parts, based on the parser in `read-only-bash.ts`. Report which commands can't be split safely. Review the existing read-only list again as part of this step.
- [x] Parse and match `Bash` rules.
- [x] Parse and match path and MCP rules.
- [x] Add the decision function, with a test for each line of the decision order and each detail under it.
- [x] Load rules from the settings files, including trust, worktrees, reloading and files that can't be parsed.

### Stage 3: apply the rules

- [x] Replace the plan mode checks in the `tool_call` handler with the decision function, and apply deny and ask rules in every mode.
- [x] Make manual mode ask about calls that aren't read-only or allowed, with "Yes" and "No, and tell pi what to do differently". Add the "Is edit review running?" event, and ask about edits when edit review is off.
- [x] Add "Yes, and don't ask again for", which saves rules.
- [x] Update the README: rules, where they come from, what isn't supported, and that they aren't a security boundary.

### Stage 4: the extension's own rule files

Each step updates the README for what it changes.

- [x] Read rules from the general file and the repository's file instead of Claude Code's files, and save rules to the repository's file. Remove the code that reads Claude Code's trust. Warn about ignored allow rules in a file that came with the repository. Protect the two new files from edits instead of Claude Code's files. When this lands, remind the user that the rules in Claude Code's files no longer apply in pi, that the ones to keep have to be copied, and that `.pi/permissions.json` has to be added to the global gitignore.
- [x] Make path patterns start from the root of the repository, in both files.
- [ ] Add the answer that saves rules for every repository.

### Stage 5: rename

- [ ] Ask the user for the new name. Rename the package and the repository, and update the install instructions. The user's own settings list the extension by path, so tell them what to change.

### Stage 6: edit review in omp

This stage needs only stage 1, so it can run any time after that.

- [ ] Ask the user to install omp. Then find out with a small throwaway extension, and update the design with the answers:
  - Can an extension show a proposed change and wait for an answer before omp's `edit` and `write` change the file?
  - Does that work with omp's own edit format, or only by replacing its tools with pi's?
  - Do the IDE client and its `ws` dependency work in Bun, which omp runs on?
  - Does the JetBrains plugin's `PI_IDE_PORT` variable reach omp?
- [ ] Add the omp entry point with its prompt and rendering, and list it in `package.json`. Test it against the mock IDE.
- [ ] Update the README: how to install it in omp, and what differs from pi. Check in omp that a review works in the IDE and in the terminal.

## Not in this plan

- **A sandbox.** Anthropic's `@anthropic-ai/sandbox-runtime` package limits what a command can do, whatever the rules say. It could be added after stage 3.
- **A reviewer for auto mode.** Claude Code's auto mode uses a second model to check actions. Auto mode here runs everything that no deny or ask rule matches.
