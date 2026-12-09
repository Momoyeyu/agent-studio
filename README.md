<p align="center">
  <img src="./resources/icon.png" alt="Agent Studio" width="84" />
</p>

<h1 align="center">Agent Studio</h1>

<p align="center">
  <strong>Organize CLI coding agents into a hierarchical <code>boss / leader / worker</code> desktop workspace.</strong>
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><img src="https://img.shields.io/github/v/release/Momoyeyu/agent-studio?style=flat-square&color=3b82f6&label=Release" alt="Latest Release" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat-square" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%C2%B7%20Windows%2011-64748b?style=flat-square" alt="macOS and Windows 11" />
</p>

<p align="center">
  <strong>English</strong> &nbsp;·&nbsp;
  <a href="./README.zh-CN.md"><strong>简体中文</strong></a> &nbsp;·&nbsp;
  <a href="https://momoyeyu.github.io/agent-studio/"><strong>Website</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><strong>Download</strong></a> &nbsp;·&nbsp;
  <a href="#quick-start"><strong>Quick Start</strong></a> &nbsp;·&nbsp;
  <a href="#studio-cli"><strong>CLI</strong></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/workspace-dark.png" />
    <img src="./assets/readme/workspace-light.png" alt="Agent Studio Desktop Workspace" width="920" />
  </picture>
</p>

<table align="center">
  <tr>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/claude.png" alt="Claude Code" width="34" /><br/><strong>Claude Code</strong><br/><code>claude</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/codex.png" alt="Codex" width="34" /><br/><strong>Codex</strong><br/><code>codex</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/gemini.png" alt="Gemini CLI" width="34" /><br/><strong>Gemini CLI</strong><br/><code>gemini</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/kimi.png" alt="Kimi Code" width="34" /><br/><strong>Kimi Code</strong><br/><code>kimi</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/agy.png" alt="Antigravity CLI" width="34" /><br/><strong>Antigravity</strong><br/><code>agy</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/opencode.svg" alt="OpenCode" width="34" /><br/><strong>OpenCode</strong><br/><code>opencode</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/qwen.png" alt="Qwen Code" width="34" /><br/><strong>Qwen Code</strong><br/><code>qwen</code></td>
  </tr>
</table>

<p align="center"><sub>Mix any built-in CLI, register custom wrapper aliases, or launch arbitrary shell commands directly.</sub></p>

---

## Core Capabilities

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/architecture-dark.svg" />
    <img src="./assets/readme/architecture-light.svg" alt="Agent Studio Hierarchy and Local Runtime Architecture" width="920" />
  </picture>
</p>

- **Hierarchical Org Tree & Drag-to-Organize** — Structure tasks as `boss` → `leader` → `worker`. Drag nodes in the sidebar to reparent subtrees, promote a new top-level `boss`, or freely reorder siblings; roles, SQLite state, and `.agent-studio/tasks/<id>/task.json` sync automatically.
- **Clean Leader Context** — High-level leaders stay aligned with your original intent, delegate heavy builds and logs to workers, audit via bounded ANSI-stripped `studio status` / `studio peek`, and steer drift early with `studio interrupt`.
- **Parent-Handled Prompts & User Escalation** — Interaction handling is built in: when a worker pauses on a TUI prompt or question, its parent leader inspects the screen (`studio peek`) and uses its own judgment to answer routine prompts (`studio respond` / `studio keys`) or surface sensitive, ambiguous choices to you (`studio escalate` → org-tree badge + desktop banner).
- **Session Capture, Auto-Resume & Import** — Captures CLI session IDs automatically so restarting a node resumes where it left off. Right-click to bind/change a Session ID, or expand **Advanced → Custom startup command** to import any existing session (`claude --resume <id>`, `codex resume <id>`, etc.).
- **Non-Interrupting Terminal Queue** — Incoming `studio send` / `studio report` messages automatically defer while you are typing or composing CJK IME input, then flush cleanly in order after you submit.
- **Native macOS & Windows 11 Desktop** — Officially supported on macOS (Apple Silicon) and Windows 11 (x64), with theme-aware native titlebars, CJK IME-friendly terminals, and clean process-tree shutdown.
- **Per-CLI Permissions, BYOK Models & Aliases** — Exposes each CLI's native permission modes, discovers local config/env BYOK models, and lets custom aliases inherit a base CLI's flags, resume, and TUI behavior. MIT-licensed and vendor-neutral: built-in presets target generic public CLIs only.
- **Zero Startup Prompt Injection & Progressive-Disclosure Skill** — Agents boot as clean native PTYs inside an isolated Node 24 kernel. The `/agent-studio` skill uses progressive disclosure: a compact `SKILL.md` covers core team commands, while `references/cli.md` and `references/supervision.md` are read on demand only when deeper detail is needed.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./assets/readme/new-task-modal.png" alt="New Task Modal with 7 CLIs and Custom Startup Command" /><br/>
      <sub><strong>7 CLI Presets & Custom Startup Command</strong> — per-CLI permissions, BYOK model picker, and session import.</sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/readme/workspace-light.png" alt="Agent Studio Light Mode Workspace" /><br/>
      <sub><strong>Native macOS &amp; Windows 11 Workspace</strong> — theme-aware titlebars, live status &amp; escalation indicators, and instant PTY switching.</sub>
    </td>
  </tr>
</table>

---

## Quick Start

### 1. Download or Run from Source

**macOS & Windows 11** — download the latest build from [**GitHub Releases**](https://github.com/Momoyeyu/agent-studio/releases/latest):

- **macOS (Apple Silicon)**: open the `.dmg` and drag **Agent Studio** to **Applications**.
  ```bash
  # If macOS Gatekeeper blocks the unsigned preview build on first launch:
  xattr -cr "/Applications/Agent Studio.app"
  ```
- **Windows 11 (x64)**: run the `.exe` NSIS installer (or launch the portable `.exe` directly). If SmartScreen prompts on an unsigned build, choose **More info → Run anyway**.

**Or build & run locally** (requires **Node.js 24+** and **pnpm 10+**):

```bash
git clone https://github.com/Momoyeyu/agent-studio.git
cd agent-studio
pnpm install
pnpm dev
```

### 2. Install Global `/agent-studio` Skill (Required)

Because Agent Studio never injects hidden startup prompts, install the global skill once so CLI agents can discover `studio` commands:

- **In-app (recommended)**: Auto-prompted on first launch, or **Settings → /agent-studio Skill → Install**.
- **CLI**: Run `studio skill install` inside any Agent Studio terminal.

Writes `~/.agents/skills/agent-studio/` (`SKILL.md` plus on-demand `references/cli.md` and `references/supervision.md`) and syncs CLI-specific skill/command paths (`~/.claude/`, `~/.codex/`, `~/.gemini/`). This progressive-disclosure layout keeps agent context light: core team rules load with `/agent-studio`, and detailed CLI flags or supervision guidance are read only when needed.

### 3. Run Your First Team

Send a prompt to `boss`:

```text
/agent-studio Recruit a dev-leader (codex, full-access) with two workers (frontend-dev, backend-dev) and an independent reviewer (claude). Keep boss focused on alignment and final review.
```

Or import an existing session via **Advanced → Custom startup command** (or `studio recruit --command`):

```bash
claude --resume <session-id>
codex resume <session-id>
agy --conversation=<conversation-id>
kimi -r <session-id>
```

---

## `studio` CLI

Available on `PATH` inside every Agent Studio terminal (supports `--json`; targets accept `<id>`, `@<id>`, `<name>`, `@<name>`, `parent`, `children`):

| Command | Action |
| --- | --- |
| `studio whoami` / `studio tree` / `studio list-presets` | Inspect node identity, full org tree, and available CLI presets |
| `studio recruit --name <name> [--parent <target>] [--preset <preset>] [--model <m>] [--mode <mode>] [--command "<cmd>"] [--role leader\|worker] [--cwd <dir>] [--brief <text>]` | Spawn a child node under yourself or `--parent` |
| `studio send <target> [message...] [--stdin] [--interrupt]` | Deliver a message to any node (queued while user is typing) |
| `studio report [message...] [--stdin]` | Report a concise completion summary to your parent |
| `studio inbox` | Read recent messages sent to you and mark them read |
| `studio status [target]` / `studio peek <target> [--lines 60]` | Audit status, pending interactions, or bounded ANSI-stripped output (`peek` alias: `tail`) |
| `studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"] [--note "..."]` | Answer a node's TUI prompt or clarification question from its parent |
| `studio keys <target> <key...> [--delay 90] [--note "..."]` | Send discrete keystrokes (`enter`, `esc`, `up`, `y`, `ctrl+c`, ...) |
| `studio escalate <target> [reason...] [--stdin]` | Escalate a node's pending prompt to the user with a reason |
| `studio interrupt <target> [--message "..."]` | Send `Esc` to stop drift and deliver a correction |
| `studio move <target> --parent <new-parent>` | Reparent a node/subtree (roles and task metadata sync automatically) |
| `studio start <target>` / `stop <target>` / `rename <target> <new-name>` / `delete <target> [--recursive]` | Manage node lifecycle |
| `studio alias add --id <id> --base <preset> --command "<cmd...>" [--name "<display>"]` | Register a wrapper/profile alias inheriting a base CLI |
| `studio skill install` | Sync the global `/agent-studio` skill (`SKILL.md` + `references/`) |

---

## Links & Development

```bash
pnpm build       # Production build (out/)
pnpm test        # Unit + real PTY/CLI integration tests (Vitest)
pnpm typecheck   # TypeScript checks (Node + Renderer)
pnpm check       # Biome lint & format check
```

- **Website & Interactive Workflow**: [momoyeyu.github.io/agent-studio](https://momoyeyu.github.io/agent-studio/)
- **UI Kit (`@agent-studio/ui`)**: [momoyeyu.github.io/agent-studio/ui](https://momoyeyu.github.io/agent-studio/ui/)
- **Open Discussion**: [Task-based vs Role-based multi-agent team structure (Issue #1)](https://github.com/Momoyeyu/agent-studio/issues/1)
- **License**: [MIT](./LICENSE)
