# `studio` CLI Reference

All commands run over the local Agent Studio control server using the session's `AGENT_STUDIO_URL` and `AGENT_STUDIO_TOKEN`. Append `--json` to any command for structured JSON output.

## Target resolution

Commands taking `<target>` accept:
- `<node-id>` or `@<node-id>` (e.g. `n-a1b2c3d4`, `@n-a1b2c3d4`)
- `<name>` or `@<name>` (e.g. `ui-worker`, `@ui-worker`)
- `self` — your own node (for `studio switch self`)
- `parent` — your direct leader
- `children` — all direct reports (broadcast)

## Inspect the team

```bash
studio whoami          # Your node, role, status, task, project, cwd, parent, children
studio tree            # Org tree: ◆ leader, ○ worker; ● running, ○ idle, ◌ starting, × exited
studio tasks [--json]  # Read-only summary of Tasks in the same project (nodes, unread, waiting, latest report)
studio list-presets    # Built-in CLI presets and user-registered aliases (alias: presets)
```

Multiple submodules of one shared goal belong in a single Task with multiple Leads; independent goals that do not interfere belong in separate Tasks. `studio tasks` is scoped to your current project and does not grant cross-Task messaging or terminal access.

## Recruit & configure nodes

```bash
studio recruit --name <name> [--parent <target> | --root] [--preset <preset>] [--model <model>]
               [--effort <level>] [--swarm | --no-swarm]
               [--mode <mode>] [--command "<cmd>"]
               [--cwd <dir>] [--brief "<text>"] [--no-start]
               [--worktree [--base <ref>]]
```

- `--preset` accepts a built-in preset ID, display name, or registered alias. Omit `--model` to use the CLI's default model.
- `--effort <level>` and `--swarm` / `--no-swarm` are native launch options kept with the node across restarts. They are only accepted where the CLI has the setting (see `studio commands <target>`), and checked before anything is created. They add launch flags or environment only; presets, aliases and user configuration stay unchanged. Pass `--effort default` to clear an inherited effort so the node returns to its CLI's own default.
- `--parent` defaults to the calling node; pass `--root` to recruit a top-level peer node in the same Task for independent parallel streams.
- `--mode` is CLI-specific: `default`, `auto`, `plan`, `accept-edits`, or `full-access`. Check `studio list-presets --json` for what each preset supports; unsupported modes fall back to the CLI's default behavior.
- `--command` overrides the launch command (rarely needed; prefer `--preset` or a registered alias). Never pass manual session persistence or resume flags (`--session-id`, `--resume`, `--no-session-persistence`, `CLAUDE_CODE_*`) — the kernel manages sessions automatically.
- `--brief` delivers an initial task brief once the node starts (write a self-contained 5-part brief: Goal, Inputs & Context, Scope & Non-goals, Verification, Integration); `--no-start` creates the node without launching its PTY.
- `--worktree [--base <ref>]` creates an isolated Git worktree and `studio/<task-slug>/<node-slug>-<shortId>` branch under `.agent-studio/tasks/<task-id>/worktrees/` (off by default). `--base` requires `--worktree`, `--worktree` cannot be combined with `--cwd`, and non-Git projects fail explicitly instead of falling back to the project directory. Output prints the assigned `cwd` and `branch` (`--json` includes `cwd`, `worktree_branch`, and `branch`).
- Roles are derived from topology: a leaf node is a `worker`, and recruiting a child automatically makes its parent a `leader`.

### Custom CLI aliases

Aliases wrap a public CLI while inheriting the base preset's capabilities (modes, model flag, resume, TUI behavior). Only the human configures aliases, in **Settings → CLI aliases**; agents cannot create, edit or delete them. Once an alias exists, use it like any preset:

```bash
studio list-presets
studio recruit --name worker-1 --preset <id> --mode auto
```

If an alias you need does not exist, use launch options (`--model`, `--effort`, `--swarm`) or a native slash command instead, or ask the human to add the alias in Settings.

## Communicate

```bash
studio send <target> "Message text"
studio send <target> --stdin < brief.md
studio send <target> --interrupt "Stop current work and do X instead."
studio send children "Sync on the shared schema before editing."

studio report "Done: ... | Verified: ... | Notes: ..."
studio report --to @leader --stdin < summary.md

studio report --user --title "Milestone reached" "All contract tests pass; ready for review."
studio report --user --stdin < milestone.md

studio inbox           # Recent messages sent to you; marks them read
```

`studio report` sends a `report`-kind message to your direct `parent` by default (`--to` overrides the target). Team deliveries can return `queued` while the receiver is busy or has protected input. Leave the queued message to Studio. If a send fails with `pasted_before_blocker`, inspect the recipient state before any retry, because the report may already be in its input box. Use it for routine deliverables, blockers, and milestone conclusions your leader needs; no ACK or reply is expected unless action is required.

`studio report --user` posts a persistent Markdown card (up to 64KB) directly to the user's Reports panel for the current task, attributed to your node. Use `--user` only for human-relevant outcomes or direct answers to the human's questions—keep routine progress, questions, and team coordination in `studio send` / plain `studio report` so the user's panel stays high-signal. Flags: `--title <text>`, `--stdin`, `--json`.

## Observe & interact with terminals

```bash
studio status                      # Your own status
studio status children             # Direct reports: liveness, unread count, pending interactions
studio status @worker              # Adds [Waiting for input: <label>] or [Escalated to user: <label>] and the reason

studio peek <target> [--lines 60]  # Live headless xterm viewport (preserves TUI layout; alias: tail)
```

### Answer prompts: `respond`, `keys`, `escalate`

Always `studio peek <target>` first to read the actual prompt before sending input.

```bash
# Type a text answer and press Enter (~120ms later by default)
studio respond @worker "Yes, use the existing schema."

# Navigate a menu first, then answer (or use --no-enter to leave text unsubmitted)
studio respond @worker --keys "down,enter" "Proceed with option 2"
studio respond @worker --keys "down,enter"          # Pure menu navigation/selection, no text
studio respond @worker --stdin --no-enter < draft.txt

# Send discrete keystrokes without typing a message
studio keys @worker enter
studio keys @worker up enter
studio keys @worker "shift+tab"
studio keys @worker "ctrl+x ctrl+s"     # Chord: flush Claude's queued messages immediately
studio keys @worker "ctrl+enter"        # Claude: send queued / pending input
studio keys @worker "ctrl+-"            # Claude: undo last edit / message
studio keys @worker "ctrl+shift+b"      # Claude: background current task
studio keys @worker "alt+enter"
studio keys @worker y
studio keys @worker --keys "down,down,enter" --delay 90 --note "Select third option"

# Hand a prompt to the desktop user
studio escalate @worker "CLI requests login credentials; needs the user to authenticate."
```

- `respond` accepts `[text...]` and/or `--keys` (to navigate first), `--no-enter` to skip the trailing Enter, `--delay <ms>` between steps, and `--note` for audit context. If neither text nor `--keys` is given and stdin is piped, it reads stdin automatically.
- `keys` accepts space- or comma-separated key names (`up enter` or `up,enter`), or `--keys`. Quote chords or single-step combos so your shell passes them intact: `"ctrl+x ctrl+s"` sends `ctrl+x` then `ctrl+s` in one call.
  - Supported names: `enter`/`return`, `esc`/`escape`, `tab`, `shift+tab`/`backtab`, `space`, `backspace`/`delete`, `up`/`down`/`left`/`right`, `home`/`end`, `pageup`/`pagedown`, `insert`, `f1`–`f12`, and single printable characters (`y`, `n`, `1`–`9`, `-`, etc.).
  - Modifiers combine with `+`: `ctrl`, `alt` (`meta`/`option`), `shift`, and `cmd` (`super`/`win`, encoded via Kitty/modifyOtherKeys when the CLI negotiates them). Examples: `ctrl+c`/`ctrl+d`/`ctrl+u`/`ctrl+n`, `ctrl+enter`, `ctrl+-`, `ctrl+shift+b`, `alt+enter`, `alt+backspace`, `cmd+k`.
- `escalate` marks the target's current interaction as escalated to the user (`escalated_to_user`) so it surfaces in the desktop UI with your reason (`[reason...]` or piped/`--stdin`).

### Interrupt generation

```bash
studio interrupt @worker
studio interrupt @worker --message "Stop exploring X; implement Y first."
```

Acts only on busy nodes; idle nodes get no extra keystrokes. Bare `studio interrupt` sends the CLI's stop keys (`Esc`, or double `Esc` on OpenCode) to halt the current turn. With `--message`, it uses the CLI's native capability to deliver the correction immediately — steering into the running turn (`Ctrl+S` on Kimi Code, `Enter` on Qwen Code) or stopping the turn first (`Esc`, or double `Esc` on OpenCode) — and prints the actual outcome (`Steered`, `Interrupted`, `was idle`, `already idle`, `Queued`, `Skipped`, `Interrupt sent … still busy`, `Interrupt failed`, or `not running`).

## Handoff

```bash
# Hand off your own session (e.g. when context is nearly full or you want a fresh CLI)
studio handoff
studio handoff --note "Finish the migration. Schema complete. Run pnpm test and report to the parent."
studio handoff --preset codex --model gpt-5 --mode full-access

# Hand off or switch a descendant node (defaults to handoff)
studio switch @worker --preset codex --note "Migration verified. No open requests. Stand by."
studio switch self --preset claude
studio switch @worker --preset gemini --no-handoff   # Bare switch (leader -> descendant only)

# Session-only native settings: relaunch with launch options instead of an alias
studio switch @worker --model opus --effort max
studio switch @worker --preset kimi --swarm
studio handoff --effort high --note "Continue the review with more reasoning."
```

- Both commands accept `--preset <id>`, `--model <m>`, `--effort <level>`, `--swarm` / `--no-swarm`, `--mode <mode>`, `--session-id <id>`, and `--note "..."`. Omit `--preset` to keep the node's current CLI and start a fresh session.
- A handoff to the same CLI keeps the node's effort and swarm settings unless you pass new ones; a handoff to another CLI starts from that CLI's defaults. Unsupported values are rejected before the current session stops.
- Studio saves `handoff.md` in the task's storage directory and includes a terminal snapshot when available. Follow the path in the prompt, which also works for relocated tasks and older workspaces. Handoff requires an existing session, terminal log, or message.
- A note is optional. Include the goal, what was verified, any work in progress, remaining requests and the relevant file or decision. A completed assignment can simply say "Complete. No outstanding requests." Use the short prompt first and consult only the missing evidence. Check running work before starting it again.
- **Permissions & guardrails:**
  - Agents can only target `self` or their own descendants — never ancestors, the root leader (unless you are the root leader targeting `self`), or siblings.
  - `studio handoff` always hands off `self`. Bare self-switching (`studio switch self --no-handoff`) is rejected so an agent never silently drops its own context; only the desktop user or a leader targeting a descendant can use `--no-handoff`.
  - Agent-initiated handoffs have a 30-second per-node cooldown to prevent a freshly handed-off session from immediately triggering another handoff on startup.

### Session history

```bash
studio history                         # Your own sessions, newest first (default 20, max 50)
studio history --before 41 --limit 50  # Older page; the footer prints the next --before
studio history 12                      # Validated source paths for entry #12
```

- One line per session: seq, kind (`launch`, `handoff`, `clear`, `resume` or `return`), preset, short session ID, start and end, predecessor (`from=#<seq>`), handoff `outcome` and `return` status. `legacy` marks handoff rows recorded before links existed; they never get a guessed predecessor.
- `studio history <seq>` prints only kernel-validated `handoff_file`, `note_file`, `terminal_file`, `transcript` and `previous_transcript` paths, never file contents. Read only the excerpts you need.
- Agents can read only their own history. Returning to a previous session is a desktop action and is not available from the CLI.

## Native CLI controls

```bash
studio commands @worker                # Launch options, known slash commands, persistence warnings
studio commands @worker --refresh      # Re-read the trusted CLI help (for example effort values)
studio commands @worker --observe      # Read the live slash palette of an idle descendant

studio command @worker /model <model> --reasoning=<level>     # Codex: model and effort from studio commands
studio command @worker --allow-persistent /fast               # Codex: saves the fast tier in user config
studio command @worker --allow-persistent /model opus         # Claude Code: may save the default model
studio command @worker --allow-persistent /effort max         # Claude Code: may save the default effort
studio command @worker /swarm on                              # Kimi Code: swarm for this session
studio command @worker --stdin < command.txt                  # Exact text from stdin instead of a command argument
```

- **Discovery.** `studio commands` lists the node's current launch settings and its launch options. Each option shows the Studio flag, the native syntax, the accepted values and where they came from. It also lists known slash commands with their origin (`capability`, `help` or `observed`), any persistence warnings, how the CLI treats unknown slash commands, and the sources that are unavailable. Use the model IDs and effort levels it reports rather than assuming a specific model exists locally. You can read your own node or a descendant. `--observe` briefly types into the target's palette, so it works on descendants only.
- **Raw line.** Studio options (`--allow-persistent`, `--stdin`, `--json`) go before the first token that starts with `/`. Everything from that token on is sent verbatim, joined by single spaces, so `--reasoning=<level>` is never read as a Studio flag. Use `--stdin` instead of a command argument (not both) to send the exact text, minus one trailing newline. The line must be a single line of at most 512 bytes with no control characters.
- **Delivery.** The command is typed into a descendant's live CLI as one clean line. There is no message envelope and no team message. An audit entry records the command name; its arguments are withheld. The CLI must be idle, with no unsent input, open dialog or queued input. Self, siblings, ancestors and other Tasks are denied.
- **Results and exit codes:**
  - `0`: `sent` or `applied`.
  - `3`: `awaiting_input`. A picker or dialog is open. Read it with `studio peek`, then answer with `studio respond`; nothing is chosen for you.
  - `2`: `blocked` (for example `busy`, `draft_pending`, `dialog_pending`, `queued`, `stale`, `unverified_command` or `persistence_unacknowledged`) or `rejected` by the CLI. The reason, the screen evidence and the next step are printed.
  - `1`: request errors (permission, invalid line, unknown target).
- **Persistence.** Commands that may save a user default (such as Claude Code `/model` and `/effort`, Codex `/fast`, or saving in Kimi Code's `/model` picker) need `--allow-persistent`, and the effect is printed. Prefer launch options (`studio switch @worker --model <model> --effort <level>`) for a one-off change that ends with the session, without creating an alias.
- **CLIs that prompt on unknown commands** (Kimi Code) only accept names Studio already knows or has observed. Run `studio commands @worker --observe` first.
- **Aliases** are configured by the human in Settings. Agents may use an existing alias with `--preset`, never create or modify one.

## Lifecycle & layout

```bash
studio start <target>              # Start a stopped node's PTY
studio restart <target>            # Restart a node's PTY in place (same preset, mode, and session)
studio rename <target> <new-name>  # Rename a node
studio move <target> --parent <new-parent>   # (alias: reparent) Move under a new parent
studio move <target> --root                  # Promote to a top-level node
studio delete <target>             # Delete a leaf node (refuses if it has children)
studio delete <target> --recursive # Delete an entire subtree
```

The root node can only be removed by deleting the task.

- `start` and `restart`: Agents may only target their own descendants; the desktop user can target any node.

## Skill installation

```bash
studio skill install
```

Recursively installs `SKILL.md` and `references/` into the global agent skill directories (`~/.agents/skills/agent-studio/`, `~/.claude/`, `~/.codex/`, `~/.gemini/`) and any registered custom wrapper homes.
