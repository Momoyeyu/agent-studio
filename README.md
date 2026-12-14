<p align="center">
  <img src="./resources/icon.png" alt="Agent Studio" width="84" />
</p>

<h1 align="center">Agent Studio</h1>

<p align="center">
  <strong>Turn the CLI agents on your machine into an engineering team—without becoming their full-time messenger.</strong>
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><img src="https://img.shields.io/github/v/release/Momoyeyu/agent-studio?style=flat-square&color=3b82f6&label=Release" alt="Latest Release" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat-square" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%C2%B7%20Windows%2011-64748b?style=flat-square" alt="macOS and Windows 11" />
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><strong>Download for macOS &amp; Windows 11</strong></a> &nbsp;·&nbsp;
  <a href="./README.zh-CN.md"><strong>简体中文</strong></a> &nbsp;·&nbsp;
  <a href="https://momoyeyu.github.io/agent-studio/"><strong>Website</strong></a> &nbsp;·&nbsp;
  <a href="#quick-start"><strong>Quick Start</strong></a> &nbsp;·&nbsp;
  <a href="#studio-cli"><strong>CLI</strong></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/workspace-dark.png" />
    <img src="./assets/readme/workspace-light.png" alt="Agent Studio workspace: org tree on the left, boss terminal in the center, Key Reports panel on the right" width="960" />
  </picture>
</p>

Agent Studio is a local desktop workspace that organizes coding CLI agents into a `boss / leader / worker` tree. You set the goal and make the calls; they split the work, write the code, review each other, and watch their own terminals.

If you like tools like orca or t3code, you'll probably enjoy Agent Studio.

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

<p align="center"><sub>Seven built-in presets, your own wrapper aliases, or any shell command.</sub></p>

---

## Why not terminal?

It works—until you're the bottleneck.

One agent runs a 30-minute build and reads ten screens of stack traces; your original request falls out of its context window, and the edits start drifting.

Open five tabs in parallel and you become the full-time messenger. One is stuck on a permission prompt, another just touched the file you're editing, and the one question that actually needs your call gets buried in scrollback.

Agent Studio is built around one idea: keep leaders sharp, and leave the logs to workers.

## How it works

- **Recruit a team in one sentence.** Tell `boss` who you need and it runs `studio recruit` to spin up leaders and workers, with per-node `--cwd` ready for separate `git worktree`s. Agents boot as clean native PTYs and load the `/agent-studio` skill on demand—no hidden startup prompts.
- **Leaders don't eat logs.** Leaders glance at a screen with `studio peek`, stop drift with `studio interrupt`, and clear routine prompts with `studio respond`. Only logins or risky choices get escalated to you.
- **Quieter coordination.** The `/agent-studio` skill assigns work by specialty and lets peers message each other directly instead of relaying through leaders. Only milestones and real decisions land in your Key Reports panel via `studio report --user`.
- **Hand off to a fresh brain.** `studio handoff` carries your context into a fresh session; `studio switch @worker --preset codex` hands a stuck worker to a different CLI.
- **Native keys, every CLI.** Foreground or freshly recruited, every node gets its CLI's native shortcuts—messages queue while you type (even mid-IME), and `Ctrl+X Ctrl+S` (or `Ctrl+Enter`) flushes Claude Code's queue right away. Paste screenshots with `Cmd+V` / `Ctrl+V`, or send chords from agents via `studio keys @worker "ctrl+x ctrl+s"`.
- **Your CLIs, your setup.** Every preset supports native permission modes and local BYOK models, plus `studio alias add` for custom wrappers. Press `Cmd/Ctrl+,` for a searchable six-section Settings page to edit aliases and check shortcuts while agents keep running.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./assets/readme/handoff.png" alt="Handoff dialog: carry the current node context into a fresh session or another CLI" /><br/>
      <sub><strong>Handoff</strong> — carry context into a new session, or hand the task to a different CLI.</sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/readme/new-task-modal.png" alt="New Task dialog with 7 CLI presets, permission modes, and an optional Session ID field" /><br/>
      <sub><strong>New Task</strong> — 7 CLI presets, native permission modes, and one-field session import.</sub>
    </td>
  </tr>
</table>

## RSI?

The agents building Agent Studio already work inside Agent Studio.

Shipping a new build no longer kills the agents running inside it—reopen and the team picks up where it left off. Updates also keep the bundled `/agent-studio` skill and `studio` CLI in sync automatically—silently, unless a global directory isn't writable, where a banner offers retry and a copyable install command. And when a context window fills up, `studio handoff` passes the torch to a fresh session, or a different CLI.

```text
Agent Studio
└─ ◆ boss                  # aligns on goals, reviews diffs, stays out of raw logs
   ├─ ◆ dev-leader         # splits work across isolated worktrees
   │  ├─ ○ kernel-dev      # PTY runtime & studio CLI
   │  └─ ○ desktop-ui-dev  # org tree, terminal, reports panel
   └─ ○ qa-reviewer        # independent review & real-machine tests
```

---

## Quick Start

### 1. Download (or run from source)

Grab the latest build from [**GitHub Releases**](https://github.com/Momoyeyu/agent-studio/releases/latest):

- **macOS (Apple Silicon)**: open `Agent-Studio-*-arm64.dmg` and drag **Agent Studio** to **Applications**. Builds aren't notarized yet; if Gatekeeper blocks the first launch, run:
  ```bash
  xattr -cr "/Applications/Agent Studio.app"
  ```
- **Windows 11 (x64)**: run `Agent-Studio-Setup-*-x64.exe`. If SmartScreen warns about an unsigned build, choose **More info → Run anyway**.

**From source** (requires **Node.js 24+** and **pnpm 10+**):

```bash
git clone https://github.com/Momoyeyu/agent-studio.git
cd agent-studio
pnpm install
pnpm dev
```

### 2. Check the `/agent-studio` skill (auto-installed)

Agent Studio never injects hidden startup prompts—on first launch and after every update, it silently installs the global `/agent-studio` skill and `studio` CLI, so there's usually nothing to click.

If auto-install fails (e.g. an unwritable directory), a banner appears at the top and a dot shows on the bottom-left Settings icon. To install or retry manually:

- **In-app**: click the Settings icon at the bottom left or press `Cmd+,` / `Ctrl+,` → **通用** → **`/agent-studio` Skill** → **立即安装** (**重试自动安装** after a failure) *(the desktop UI is currently in Chinese; labels above match the buttons on screen)*.
- **Terminal**: run `studio skill install` inside any Agent Studio terminal.

This writes `~/.agents/skills/agent-studio/` (`SKILL.md` plus on-demand `references/`) and syncs CLI skill paths (`~/.claude/`, `~/.codex/`, `~/.gemini/`).

<p align="center">
  <img src="./assets/readme/settings-fullpage.png" alt="Full-page Settings with six sidebar sections, search, and editable CLI aliases" width="880" /><br/>
  <sub><strong>Full-page Settings</strong> (<code>Cmd/Ctrl+,</code>) — six sections, search, and editable CLI aliases, without pausing running agents.</sub>
</p>

### 3. Give `boss` its first brief

Create a task and send this to `boss`:

```text
/agent-studio Recruit a dev-leader (codex, full-access) with two workers (frontend, backend) working in separate git worktrees, plus an independent reviewer (claude). Keep boss focused on alignment and final review; post milestones or decisions to me with studio report --user.
```

Already have a session you want to bring in? Paste its ID into **Session ID（可选）** when creating a task or recruiting a member, or expand **高级 → 自定义启动指令** (`claude --resume <id>`, `codex resume <id>`, `kimi --session <id>`, `agy --conversation <id>`).

## When not to use it

Changing two lines of config? Just open a CLI—it's faster. Reach for Agent Studio when you catch yourself thinking, "I could split this into three parallel pieces, and have someone else review the diff."

Local-first · No account required · MIT licensed.

---

## `studio` CLI

Available on `PATH` inside every Agent Studio terminal. Every command accepts `--json`; `<target>` accepts `<id>`, `@<id>`, `<name>`, `@<name>`, `self`, `parent`, or `children`.

| Command | Action |
| --- | --- |
| `studio whoami` / `tree` / `list-presets` | Inspect your identity, the live org tree, and available CLI presets |
| `studio recruit --name <n> [--parent <t>] [--preset <p>] [--model <m>] [--mode <mode>] [--role leader\|worker] [--cwd <dir>] [--command "<cmd>"] [--brief "<text>"] [--no-start]` | Spawn a child node under yourself or `--parent` |
| `studio send <target> [message...] [--stdin] [--interrupt]` | Deliver a message to any node (queued while the user is typing) |
| `studio report [--to <target>] [message...] [--stdin]` | Report a concise summary to your leader (default: `parent`) |
| `studio report --user [--title <title>] [markdown...] [--stdin]` | Pin a milestone or decision card to the user's Key Reports panel |
| `studio inbox` | Read recent messages sent to you and mark them read |
| `studio status [target]` / `peek <target> [--lines 60]` | Check status & pending prompts, or read a bounded terminal screen (`peek` alias: `tail`) |
| `studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"] [--note "..."]` | Answer a node's TUI prompt or clarification question |
| `studio keys <target> <key...> [--delay 90] [--note "..."]` | Send keystrokes or chords (`enter`, `esc`, `ctrl+c`, `"ctrl+x ctrl+s"`, ...) |
| `studio escalate <target> [reason...] [--stdin]` | Hand a node's pending prompt to the desktop user with a reason |
| `studio interrupt <target> [--message "..."]` | Send `Esc` to stop drift, optionally followed by a course correction |
| `studio handoff [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."]` | Hand your own session off to a fresh context (optionally another CLI) |
| `studio switch <target> [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."] [--no-handoff]` | Hand off a descendant session to a fresh context or another CLI |
| `studio move <target> --parent <new-parent> \| --before <sibling> \| --after <sibling>` | Reparent a node/subtree or reorder siblings |
| `studio start <t>` / `stop <t>` / `rename <t> <new-name>` / `delete <t> [--recursive]` | Manage node lifecycle |
| `studio alias add --id <id> --base <preset> --command "<cmd...>" [--name "<display>"]` | Register a custom wrapper alias inheriting a base CLI |
| `studio skill install` | Install or sync the global `/agent-studio` skill |

---

## Development & Links

```bash
pnpm build       # Production build (out/)
pnpm test        # Unit + real PTY/CLI integration tests (Vitest)
pnpm test:ci     # Deterministic cross-platform contract suite
pnpm typecheck   # TypeScript checks (Node + Renderer)
pnpm check       # Biome lint & format check
```

- **Website & Interactive Workflow**: [momoyeyu.github.io/agent-studio](https://momoyeyu.github.io/agent-studio/)
- **UI Component Gallery**: [momoyeyu.github.io/agent-studio/ui](https://momoyeyu.github.io/agent-studio/ui/)
- **Open Discussion**: [Task-based vs role-based multi-agent team structure (Issue #1)](https://github.com/Momoyeyu/agent-studio/issues/1)
- **License**: [MIT](./LICENSE)
