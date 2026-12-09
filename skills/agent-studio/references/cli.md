# `studio` CLI Reference

All commands run over the local Agent Studio control server using the session's `AGENT_STUDIO_URL` and `AGENT_STUDIO_TOKEN`. Append `--json` to any command for structured JSON output.

## Target resolution

Commands taking `<target>` accept:
- `<node-id>` or `@<node-id>` (e.g. `n-a1b2c3d4`, `@n-a1b2c3d4`)
- `<name>` or `@<name>` (e.g. `ui-worker`, `@ui-worker`)
- `parent` — your direct leader
- `children` — all direct reports (broadcast)

## Inspect the team

```bash
studio whoami          # Your node, role, status, task, project, cwd, parent, children
studio tree            # Org tree: ◆ leader, ○ worker; ● running, ○ idle, ◌ starting, × exited
studio list-presets    # Built-in CLI presets and user-registered aliases (alias: presets)
```

## Recruit & configure nodes

```bash
studio recruit --name <name> [--parent <target>] [--preset <preset>] [--model <model>]
               [--mode <mode>] [--command "<cmd>"] [--role leader|worker]
               [--cwd <dir>] [--brief "<text>"] [--no-start]
```

- `--preset` accepts a built-in preset ID, display name, or registered alias. Omit `--model` to use the CLI's default model.
- `--mode` is CLI-specific: `default`, `auto`, `plan`, `accept-edits`, or `full-access`. Check `studio list-presets --json` for what each preset supports; unsupported modes fall back to the CLI's default behavior.
- `--command` overrides the launch command (e.g. resuming an existing session: `"claude --resume <session-id>"`).
- `--brief` delivers an initial task brief once the node starts; `--no-start` creates the node without launching its PTY.
- Recruiting a child automatically promotes a `worker` to `leader`.

### Custom CLI aliases

To launch a public CLI through a user-configured wrapper, register an alias that inherits the base preset's capabilities (modes, model flag, resume, TUI behavior):

```bash
studio alias add --id <id> --base <preset> --command "<cmd...>" [--name "<display>"]
studio recruit --name worker-1 --preset <id> --mode auto
```

## Communicate

```bash
studio send <target> "Message text"
studio send <target> --stdin < brief.md
studio send <target> --interrupt "Stop current work and do X instead."
studio send children "Sync on the shared schema before editing."

studio report "Done: ... | Verified: ... | Notes: ..."
studio report --to @boss --stdin < summary.md

studio inbox           # Recent messages sent to you; marks them read
```

`studio report` sends a `report`-kind message to `parent` by default (`--to` overrides the target).

## Observe & interact with terminals

```bash
studio status                      # Your own status
studio status children             # Direct reports: liveness, unread count, pending interactions
studio status @worker              # Adds pending_interaction: [等待交互: <label>] / [已上报用户: <label>] — <reason>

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
studio keys @worker y
studio keys @worker --keys "down,down,enter" --delay 90 --note "Select third option"

# Hand a prompt to the desktop user
studio escalate @worker "CLI requests login credentials; needs the user to authenticate."
```

- `respond` accepts `[text...]` and/or `--keys` (to navigate first), `--no-enter` to skip the trailing Enter, `--delay <ms>` between steps, and `--note` for audit context. If neither text nor `--keys` is given and stdin is piped, it reads stdin automatically.
- `keys` accepts space- or comma-separated key names (`up enter` or `up,enter`), or `--keys`.
  - Supported names: `enter`/`return`, `esc`/`escape`, `tab`, `shift+tab`/`backtab`, `space`, `backspace`, `up`/`down`/`left`/`right`, `ctrl+c`/`ctrl+d`/`ctrl+u`/`ctrl+y`, and single printable characters (`y`, `n`, `1`–`9`, etc.).
- `escalate` marks the target's current interaction as escalated to the user (`escalated_to_user`) so it surfaces in the desktop UI with your reason (`[reason...]` or piped/`--stdin`).

### Interrupt generation

```bash
studio interrupt @worker
studio interrupt @worker --message "Stop exploring X; implement Y first."
```

Sends `Esc` to halt the current generation, optionally followed by a corrective message.

## Lifecycle & layout

```bash
studio start <target>              # Start a stopped node's PTY
studio stop <target>               # Stop a node's PTY
studio rename <target> <new-name>  # Rename a node
studio move <target> --parent <new-parent>   # (alias: reparent)
studio move <target> --before <sibling>   # Reorder among siblings
studio move <target> --after <sibling>
studio delete <target>             # Delete a leaf node (refuses if it has children)
studio delete <target> --recursive # Delete an entire subtree
```

The root node can only be removed by deleting the task.

## Skill installation

```bash
studio skill install
```

Recursively installs `SKILL.md` and `references/` into the global agent skill directories (`~/.agents/skills/agent-studio/`, `~/.claude/`, `~/.codex/`, `~/.gemini/`) and any registered custom wrapper homes.
