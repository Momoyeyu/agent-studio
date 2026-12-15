<p align="center">
  <img src="./resources/icon.png" alt="Agent Studio" width="84" />
</p>

<h1 align="center">Agent Studio</h1>

<p align="center">
  <strong>Turn coding CLIs into a recursive Leader/Worker team—built for real concurrency, not tab babysitting.</strong>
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
  </picture><br/>
  <sub>Left: live org tree &nbsp;·&nbsp; Center: a native CLI terminal &nbsp;·&nbsp; Right: Key Reports—only milestones and decisions reach you.</sub>
</p>

If you use **Orca**, **t3code**, or similar agent desktops, Agent Studio offers a different—and for multi-agent work, better—experience: it gives the CLIs you already use an org chart and a chain of command, so adding agents scales output instead of scrollback.

| | Typical agent IDEs / desktops | Agent Studio |
| --- | --- | --- |
| **Organization** | Workspace / session lists; flat dispatch or experimental task DAGs | **Recursive `Leader / Worker` tree** — leads absorb worker logs and specialists talk directly, keeping the top context sharp from 3 agents to dozens |
| **CLI integration** | Per-vendor SDK / protocol adapters, each with minimum CLI versions | **One native PTY per node** — drives any CLI or custom wrapper script losslessly, with zero startup prompt injection and native shortcuts intact |
| **Context continuity** | Switching models or tools usually means starting a new session | **Same-seat Handoff** — carry context into a fresh session or another CLI in place; role, org links, inbox, and working directory stay put |
| **Footprint** | Full IDEs bundling editors, browsers, and cloud relays | **Pure local command deck** — no account, no cloud relay; app resources down 88% on macOS / 85% on Windows, and 50 idle agents use 0.60% kernel CPU on macOS (0.15–0.29% on Windows) |

---

## 1. Run an org chart, not a tab bar

Give `boss` one goal and it runs `studio recruit` to spin up leads and workers, each with its own `--cwd` ready for isolated `git worktree`s. Leads watch terminals with `studio peek`, clear routine prompts with `studio respond`, and stop drift with `studio interrupt`—so dozens of parallel agents don't bury the one decision that needs you. Only milestones and real trade-offs reach your Key Reports panel via `studio report --user`.

```text
◆ boss                  # aligns on goals, reviews diffs, makes the calls
 ├─ ◆ dev-leader        # splits work across worktrees, absorbs worker logs
 │   ├─ ○ kernel-dev    # PTY runtime & studio CLI
 │   └─ ○ desktop-dev   # org tree, terminal, reports panel
 └─ ○ qa-reviewer       # independent review & real-OS tests
```

<sub>Agent Studio's own dev team works inside this tree—cold-restoring 45 agents takes 0.84s on macOS (1.3s on Windows), or keep agents running on quit and reconnect in ~0.4s without restarting a single CLI.</sub>

## 2. Hand off in the same seat

Context window full, or one CLI stuck on a problem another solves better? `studio handoff` writes a handoff brief and opens a fresh session in place; `studio switch @worker --preset codex` hands that worker's seat to a different CLI. The node keeps its role, parent and children, inbox, and working directory.

<p align="center">
  <img src="./assets/readme/handoff.png" alt="Handoff dialog: carry the current node context into a fresh session or another CLI" width="440" /><br/>
  <sub><strong>Handoff</strong> — choose a target CLI and permission mode; the handoff brief is written from the current session.</sub>
</p>

## 3. Any CLI, zero injection, fully native

Every node is a real PTY running the actual binary: 7 built-in presets, your own wrapper aliases (`studio alias add`), or any shell command. Each node header shows its CLI, model, permission mode, and Session ID at a glance. Native TUI shortcuts work in foreground and freshly recruited nodes alike—messages queue while you type (even mid-IME), `Ctrl+X Ctrl+S` (or `Ctrl+Enter`) flushes Claude Code's queue, and `Cmd+V` / `Ctrl+V` pastes screenshots straight in. Agents can send chords too (`studio keys @worker "ctrl+x ctrl+s"`). Team conventions live in the on-demand `/agent-studio` skill, never in hidden startup prompts.

<table align="center">
  <tr>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/claude.png" alt="Claude Code" width="30" /><br/><strong>Claude Code</strong><br/><code>claude</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/codex.png" alt="Codex" width="30" /><br/><strong>Codex</strong><br/><code>codex</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/gemini.png" alt="Gemini CLI" width="30" /><br/><strong>Gemini CLI</strong><br/><code>gemini</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/kimi.png" alt="Kimi Code" width="30" /><br/><strong>Kimi Code</strong><br/><code>kimi</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/agy.png" alt="Antigravity CLI" width="30" /><br/><strong>Antigravity</strong><br/><code>agy</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/opencode.svg" alt="OpenCode" width="30" /><br/><strong>OpenCode</strong><br/><code>opencode</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/qwen.png" alt="Qwen Code" width="30" /><br/><strong>Qwen Code</strong><br/><code>qwen</code></td>
  </tr>
</table>

<p align="center">
  <img src="./assets/readme/new-task-modal.png" alt="New Task dialog with 7 CLI presets, permission modes, and an optional Session ID field" width="440" /><br/>
  <sub>Native permission modes, local BYOK model discovery, and one-field Session ID import.</sub>
</p>

---

## Quick Start

### 1. Download (or run from source)

Grab the latest build from [**GitHub Releases**](https://github.com/Momoyeyu/agent-studio/releases/latest):

- **macOS (Apple Silicon)**: open `Agent-Studio-*-arm64.dmg` and drag **Agent Studio** to **Applications**. Builds aren't notarized yet; if Gatekeeper blocks the first launch, run `xattr -cr "/Applications/Agent Studio.app"`.
- **Windows 11 (x64)**: run `Agent-Studio-Setup-*-x64.exe`. If SmartScreen warns about an unsigned build, choose **More info → Run anyway**.

**From source** (requires **Node.js 24+** and **pnpm 10+**):

```bash
git clone https://github.com/Momoyeyu/agent-studio.git
cd agent-studio
pnpm install
pnpm dev
```

### 2. Open it—the `/agent-studio` skill installs itself

On first launch and after every update, Agent Studio silently installs the `/agent-studio` skill and `studio` CLI globally for your CLIs. If a global directory isn't writable, a banner offers a one-click retry (**设置** `Cmd/Ctrl+,` → **通用** → **`/agent-studio` Skill** → **重试自动安装**; desktop UI is currently in Chinese) or you can run `studio skill install` in any Agent Studio terminal.

<p align="center">
  <img src="./assets/readme/settings-fullpage.png" alt="Full-page Settings with six sidebar sections, search, and editable CLI aliases" width="760" /><br/>
  <sub><strong>Settings</strong> (<code>Cmd/Ctrl+,</code>) — six searchable sections for aliases, shortcuts, and recovery &amp; background behavior, without pausing running agents.</sub>
</p>

### 3. Give `boss` its first brief

Create a task and send this to `boss`:

```text
/agent-studio Recruit a dev-leader (codex, full-access) with two workers (frontend, backend) working in separate git worktrees, plus an independent reviewer (claude). Keep boss focused on alignment and final review; post milestones or decisions to me with studio report --user.
```

Bringing an existing session? Paste its ID into **Session ID（可选）** when creating a task or recruiting a member (`claude --resume <id>`, `codex resume <id>`, `kimi --session <id>`, `agy --conversation <id>`).

## When not to use it

Editing two lines of config, or looking for a built-in code editor and cloud-triggered bots? A single CLI or a full agent IDE is a better fit. Reach for Agent Studio when a goal needs several CLIs working in parallel under a clear chain of command—entirely on your own machine.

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
