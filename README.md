# Agent Studio

An AI-native desktop workspace for organizing CLI coding agents into a hierarchical **leader / worker** org tree.

High-level leaders keep their context clean and aligned with your intent, delegate heavy work to workers, audit progress on demand, and step in to correct drift early.

## Why Agent Studio

- **Multi-level org tree**: Every task is a tree of `leader` and `worker` nodes. Any node that recruits children becomes a leader; the root node is always a leader.
- **Clean leader context**: Leaders inspect workers with bounded, ANSI-stripped snapshots (`studio status`, `studio peek`) instead of pulling full build logs into their own context.
- **Supervise & correct drift**: Interrupt off-track workers with `studio interrupt <target> --message "..."` or `studio send --interrupt`, and recruit independent reviewers when needed.
- **AI-native, zero startup prompt injection**: Agents are launched cleanly. Team orchestration is taught on demand via the globally installed `/agent-studio` skill and the `studio` CLI.
- **Import existing sessions & custom startup commands**: When creating a task or recruiting an agent, you can either pick a CLI preset (with per-CLI permissions & BYOK model discovery) or pass any custom startup command (e.g. `claude --resume <id>`, `codex resume <id>`, `agy --conversation=<id>`, `kimi -r <id>`) to attach an existing session or use any CLI flag directly through your login shell.
- **One directory, many tasks**: Tasks live under `<root>/.agent-studio/tasks/<task-id>/`. Agent Studio writes `*` to `<root>/.agent-studio/.gitignore` automatically so your repository's `git status` stays clean.
- **Native desktop UI**: A polished macOS-first workspace with unified titlebar chrome, official CLI brand icons, inline rename, right-click menus, and instant terminal switching—built on `@agent-studio/ui` (`src/ui/`) with Dark and Light theme support.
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

## Global `/agent-studio` Skill Installation (Required)

Because Agent Studio never injects hidden startup prompts into your agents, you **must install the `agent-studio` skill globally** so your CLI agents know how to use the `studio` team commands.

1. **In-app one-click install (recommended)**: On startup, Agent Studio automatically checks whether the global skill is installed and prompts you to install it in one click. You can also run **Settings → /agent-studio 全局 Skill → 一键全局安装** anytime.
2. **Via CLI**: Inside any Agent Studio terminal, run:
   ```bash
   studio skill install
   ```
3. **Manual global install**: Copy [`skills/agent-studio/SKILL.md`](./skills/agent-studio/SKILL.md) to your global agent skills directory (`~/.agents/skills/agent-studio/SKILL.md`, plus `~/.claude/skills/agent-studio/SKILL.md` and `~/.codex/skills/agent-studio/SKILL.md`).

One-click / CLI installation writes all supported global locations automatically:
- `~/.agents/skills/agent-studio/SKILL.md` (universal global skills path used by AGY, Kimi, Codex, OpenCode, etc.)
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

## Importing Existing Sessions & Custom Startup Commands

When creating a task or recruiting a node, expand **Import existing session / Custom startup command (导入已有会话 / 自定义启动指令)** to run any command directly through your login shell (`$SHELL -lic` on macOS/Linux, `cmd.exe /d /s /c` on Windows):

```bash
claude --resume <session-id>
codex resume <session-id>
agy --conversation=<conversation-id>
kimi -r <session-id>
gemini --resume <session-id>
```

You can also recruit via CLI with `--command`:

```bash
studio recruit --name continued-lead --command "claude --resume <session-id>"
```

Agent Studio automatically infers the CLI brand icon and TUI input behavior from the command while giving you 100% access to every flag your CLI supports.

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
