# Agent Studio

An AI-native desktop workspace for organizing CLI coding agents into a hierarchical **leader / worker** org tree.

High-level leaders keep their context clean and aligned with your intent, delegate heavy work to workers, audit progress on demand, and step in to correct drift early.

## Why Agent Studio

- **Multi-level org tree**: Every task is a tree of `leader` and `worker` nodes. Any node that recruits children becomes a leader; the root node is always a leader.
- **Clean leader context**: Leaders inspect workers with bounded, ANSI-stripped snapshots (`studio status`, `studio peek`) instead of pulling full build logs into their own context.
- **Supervise & correct drift**: Interrupt off-track workers with `studio interrupt <target> --message "..."` or `studio send --interrupt`, and recruit independent reviewers when needed.
- **AI-native, zero startup prompt injection**: Agents are launched cleanly. Team orchestration is taught on demand via the `/agent-studio` skill and the `studio` CLI.
- **One directory, many tasks**: Tasks live under `<root>/.agent-studio/tasks/<task-id>/`. Agent Studio writes `*` to `<root>/.agent-studio/.gitignore` automatically so your repository's `git status` stays clean.
- **Minimal desktop UI**: An IDE-style org tree with icon actions, inline rename, right-click menus, and instant terminal switching—built on the internal `@agent-studio/ui` component library (`src/ui/`) with full Dark and Light theme support.
- **Per-CLI permissions & BYOK models**: Each preset exposes its native permission modes (`default`, `auto`, `full-access`, plus CLI-specific modes such as `plan` or `accept-edits`). The model picker combines built-in suggestions with models discovered from local CLI configs and environment variables, and accepts any custom BYOK model ID.
- **Custom CLI aliases**: Launch any CLI through a custom command or profile while inheriting the base CLI's model, permission, resume, and TUI behavior.

## Architecture

```text
┌──────────────────────────── Electron Desktop ────────────────────────────┐
│ Renderer (React + xterm.js)  ◄── Typed IPC ──►  Preload  ◄──►  Main      │
└────────────────────────────────────────────────────────┬─────────────────┘
                                                         │ spawns & supervises
                                                         ▼
┌──────────────────── Local Node 24 Kernel (loopback HTTP + WebSocket) ────┐
│  SQLite (node:sqlite) · PTY Manager (@lydell/node-pty) · TUI Input Writer │
└───────────┬───────────────────────────────────────────────┬──────────────┘
            │ PTY stdin/stdout                              │ studio CLI
            ▼                                               ▼
     ┌────────────┐     ┌────────────┐               ┌────────────┐
     │ Root Leader│ ──► │ Sub-leader │ ──► Workers   │  studio    │
     └────────────┘     └────────────┘               └────────────┘
```

The PTY kernel runs in a plain Node.js 24 child process, avoiding native-module ABI rebuilds against Electron while keeping agent sessions isolated from window reloads.

## Requirements

- macOS or Linux (Windows support is experimental)
- Node.js **24+** and pnpm 10+

## Quick Start

```bash
pnpm install
pnpm dev          # Build & launch the Electron desktop app with HMR
```

Other commands:

```bash
pnpm build        # Production build into out/
pnpm start        # Preview the production build in Electron
pnpm test         # Run unit + real PTY/CLI integration tests (Vitest)
pnpm typecheck    # Type-check Main/Preload/Kernel/CLI and Renderer
pnpm check        # Biome lint & format check
```

## Using the `/agent-studio` Skill

Open **Settings → Install Skill** in the app (or run `studio skill install` inside any Agent Studio terminal) to install the skill into:
- `~/.agents/skills/agent-studio/SKILL.md`
- `~/.claude/skills/agent-studio/SKILL.md` and `~/.claude/commands/agent-studio.md`
- `~/.codex/skills/agent-studio/SKILL.md`
- `~/.gemini/commands/agent-studio.toml`

Then talk to any node in Agent Studio:

```text
/agent-studio Create two leaders named ui and api, each with one worker.
Leaders use claude in auto mode; workers use codex in full-access mode with default models.
```

```text
/agent-studio Ask @ui to recruit a reviewer using codex and review the worker's diff.
```

## `studio` CLI Reference

Inside any Agent Studio terminal, `studio` (alias `agent-studio`) is on `PATH`:

| Command | Purpose |
| --- | --- |
| `studio whoami` | Show your node ID, role, parent, children, and cwd |
| `studio tree` | Print the task's org tree with IDs and statuses |
| `studio list-presets` | List built-in CLI presets and custom aliases |
| `studio recruit --name <n> [--parent <t>] [--preset <p>] [--model <m>] [--mode default\|auto\|full-access] [--role leader\|worker] [--brief "..."]` | Create and start a child node (supports `--parent` for multi-level trees) |
| `studio send <target> "..." [--stdin] [--interrupt]` | Send a message directly to a node's terminal |
| `studio report "..." [--stdin]` | Send a concise completion summary to your parent |
| `studio status [target]` | Show status, last active time, unread count, preset/model/cwd |
| `studio peek <target> [--lines 60]` (alias `tail`) | Read bounded, ANSI-stripped recent terminal output |
| `studio interrupt <target> [--message "..."]` | Send Esc to interrupt and optionally deliver a correction |
| `studio inbox` | Read recent messages addressed to you |
| `studio start` / `stop` / `rename` / `delete <target> [--recursive]` | Manage node lifecycle |
| `studio alias add --id <id> --base <preset> --command "<cmd...>"` | Register a wrapper alias inheriting a base CLI |
| `studio skill install` | Install the `/agent-studio` skill for supported CLIs |

**Targets** accept `<node-id>`, `@<node-id>`, `<name>`, `@<name>`, `parent`, or `children`. Pass `--json` to any command for structured output.

## Built-in CLI Presets & Aliases

Built-in presets cover public CLI agents: `claude`, `codex`, `gemini`, `kimi`, `agy`, `opencode`, and `qwen`.

To launch a CLI with a custom command or isolated config profile, add an alias in **Settings → CLI Alias** or via CLI:

```bash
studio alias add --id codex-work --base codex --command "env CODEX_HOME=~/.codex-work codex" --name "Codex (Work)"
studio recruit --name reviewer --preset codex-work --mode full-access
```

Aliases inherit the base preset's permission flags (`default` / `auto` / `full-access`), `--model` handling, native session capture/resume, and TUI input behavior.

## Website & `@agent-studio/ui`

The product website and interactive documentation live in [`docs/`](./docs) and deploy to GitHub Pages from the **`master`** branch via [`.github/workflows/pages.yml`](./.github/workflows/pages.yml):

- **`docs/index.html`** — Product homepage with **Product**, **Workflow** (interactive SVG architecture), and **CLI & Skill** (command reference + alias builder) tabs, plus direct navigation to the UI Kit.
- **`docs/workflow.html`** — Standalone interactive SVG workflow page, sharing `docs/shared/workflow.css` and `docs/shared/workflow.js`.
- **`docs/ui/index.html`** — `@agent-studio/ui` component library docs with live prop playgrounds, semantic design tokens, and Dark/Light theme switching.

[`src/ui/`](./src/ui) is Agent Studio's clean-room, MIT-licensed internal React 19 component library built on Radix UI primitives and Tailwind v4 semantic `--as-*` tokens. It provides `Button`, `IconButton`, `Input`, `Combobox`, `SegmentedControl`, `Modal`, `Menu`, `Switch`, `Tooltip`, `Toast`, `TreeItem`, and `StatusDot` with keyboard accessibility and Dark/Light theme parity.

## License

[MIT](./LICENSE)
