<p align="center">
  <img src="./resources/icon.png" alt="Agent Studio" width="84" />
</p>

<h1 align="center">Agent Studio</h1>

<p align="center">
  <strong>Orchestrate coding CLIs as elastic Leader/Worker teams—with same-seat Handoff and Key Reports that bring only decisions to you.</strong>
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><img src="https://img.shields.io/github/v/release/Momoyeyu/agent-studio?style=flat-square&color=3b82f6&label=Release" alt="Latest Release" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat-square" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%C2%B7%20Windows%2011-64748b?style=flat-square" alt="macOS and Windows 11" />
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><strong>Download for macOS (Apple Silicon)</strong></a> &nbsp;·&nbsp;
  <a href="./README.zh-CN.md"><strong>简体中文</strong></a> &nbsp;·&nbsp;
  <a href="https://momoyeyu.github.io/agent-studio/"><strong>Website</strong></a> &nbsp;·&nbsp;
  <a href="#quick-start"><strong>Quick Start</strong></a> &nbsp;·&nbsp;
  <a href="#studio-cli"><strong>CLI</strong></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/workspace-dark.png" />
    <img src="./assets/readme/workspace-light.png" alt="Agent Studio workspace: Leader/Worker team forest on the left, Chat timeline in the center, Key Reports panel on the right" width="960" />
  </picture><br/>
  <sub>Left: Leader/Worker team forest &nbsp;·&nbsp; Center: Chat &amp; Terminal views &nbsp;·&nbsp; Right: Key Reports—only milestones and decisions reach you.</sub>
</p>

If you use **Orca**, **t3code**, or similar agent desktops, Agent Studio offers a different—and for multi-agent work, better—experience. Tools like Orca center on multi-terminal management and tool integration, with orchestration on the side; Agent Studio is built around **orchestration itself**: an elastic Leader/Worker org tree, same-seat **Handoff**, and **Key Reports** that surface only conclusions and decisions.

| | Typical agent IDEs / desktops | Agent Studio |
| --- | --- | --- |
| **Core focus** | Multi-terminal management &amp; tool integration; orchestration is an add-on (flat session lists or experimental modes) | **Orchestration-first `Leader / Worker` forest** — mid-level leads absorb worker logs, specialists coordinate directly, and adding agents scales output instead of scrollback |
| **Context continuity** | Switching models or tools usually means starting a new session or tab | **Same-seat Handoff** — carry context into a fresh session or another CLI in place; role, org links, inbox, working directory, and chat timeline stay put |
| **Decisions &amp; progress** | Digging through terminal scrollback and tab notifications to find what needs you | **Key Reports** — milestone conclusions and real trade-offs arrive as Markdown cards across one task or the whole project, so you never play messenger |
| **Footprint &amp; review** | Full IDEs bundling editors, browsers, and cloud relays | **Local command deck with Chat &amp; Diff review** — structured Chat &amp; Terminal views across 7 built-in CLIs, line-level Diff annotations, and idle auto-sleep; no account, no cloud relay, 0.60% kernel CPU for 50 idle agents on macOS (v0.6.x benchmark) |

---

## 1. Run an org chart, not a tab bar

The sidebar groups tasks by project. Use **+** beside a group to create a task there. Drag a task onto a project name or **独立任务** (independent tasks), or choose **移动到项目…** from its menu. Moving a task keeps its working directories and sessions intact. Expand the task to manage its agents.

Give your first agent a goal and it runs `studio recruit` to spin up leads and workers, each in its own `--cwd` or one-click `--worktree` (with uncommitted and unpushed work protected on delete). Roles follow the tree: any node with children is a `leader`, leaves are `worker`s, and `studio recruit --root` (or **新建顶层 Agent**) starts another top-level team alongside. Leads watch terminals with `studio peek`, clear routine prompts with `studio respond`, stop drift with `studio interrupt`, and scan other tasks with `studio tasks`—so dozens of parallel agents don't bury the one decision that needs you. Independent features A/B/C/D advance like an OS pipeline, stage by stage: while devs build feature B, QA is already verifying feature A and a PM agent is scoping C and D, instead of everyone waiting in lockstep on one ticket.

```text
◆ product-team          # leader: aligns on goals, reviews diffs, makes the calls
 ├─ ◆ dev-leader        # leader: splits work across worktrees, absorbs worker logs
 │   ├─ ○ kernel-dev    # worker: PTY runtime & studio CLI
 │   └─ ○ desktop-dev   # worker: team tree, Chat view, reports panel
 └─ ○ qa-reviewer       # worker: independent review & real-OS tests
○ research-scout        # top-level worker: explores options in parallel (recruit --root)
```

In Chat view, your prompts stay in right-aligned bubbles while other agents' dispatches and reports arrive as left-aligned cards—click any sender to jump straight to that node—and messages sent by the current agent appear as a lightweight delivery strip (queued / delivered / failed).

Large teams stay light: selecting a dormant or exited node resumes its session automatically (without re-launching a node that just failed during the same visit), and a single **Restart** button in the header and context menu replaces the old Start/Stop pair—restarting in place with the same CLI, permission mode, and session. Reopening the app wakes nodes on demand when you select or message them instead of launching every historical node at once, and fully idle background nodes auto-sleep after ~10 minutes by default (configurable in Settings, with per-node **Keep Awake** / `保持唤醒`). A node never auto-sleeps while it has an unsent draft, a running background command, or a pending interaction.

## 2. Key Reports: conclusions, not scrollback

Routine progress stays inside the team; only milestone conclusions and real trade-offs reach **Key Reports** via `studio report --user`. Flip between the current task and the whole project—opening the panel jumps to the first unread card across a dashed divider—and press `Cmd+.` (`Ctrl+Shift+.` on Windows) to toggle the panel, or click its expand button (`展开为宽抽屉阅读`) to open a wide overlay for long reports (`Esc` docks it back) without squeezing any terminal. Unified status dots (blue working · green idle · red error · gray offline) roll up from node to task to project, and conversations mark themselves read while you follow the bottom. When the window is unfocused, coalesced macOS notifications and a Dock badge jump straight to the agent waiting on your call.

<p align="center">
  <img src="./assets/readme/reports-wide.png" alt="Key Reports panel showing Markdown milestone cards, checklists, and summary tables from the team" width="960" /><br/>
  <sub><strong>Key Reports</strong> — milestone cards across the current task or the entire project, with unified status dots and needs-decision badges.</sub>
</p>

## 3. Hand off in the same seat

Context window full, or one CLI stuck on a problem another solves better? `studio handoff` writes a handoff brief and opens a fresh session in place; `studio switch @worker --preset codex` hands that worker's seat to a different CLI. The node keeps its place in the tree, inbox, working directory, and continuous chat timeline. Just changing models or permission modes? Node Settings hot-saves defaults without restarting the session, and the top-bar model picker lists your local models—highlighting the active session model and syncing live with `/model` inside the CLI. If another node holds the same session, a conflict banner names the holder's Project / Task / Node and status with a one-click release-and-resume button (`解除占用并恢复`; desktop UI copy is currently Chinese) that won't stop nodes already on another session; upgrades also self-heal stale ownership records idempotently on open.

<p align="center">
  <img src="./assets/readme/handoff.png" alt="Handoff dialog: carry the current node context into a fresh session or another CLI" width="440" /><br/>
  <sub><strong>Handoff</strong> — choose a target CLI and permission mode; the handoff brief is written from the current session.</sub>
</p>

## 4. Review and steer in Chat or Terminal

One global **对话 | 终端** (Chat | Terminal) toggle (`Cmd/Ctrl+Shift+J`) now covers all 7 built-in CLIs—Claude Code, Codex, Gemini CLI, Kimi Code, Antigravity CLI, OpenCode, and Qwen Code—and stays in your chosen view as you switch nodes or tasks, putting keyboard focus straight into the CLI when you switch to Terminal. Tool calls and thinking collapse per turn into single-line summaries with duration while final answers and errors expand in full, styled with each CLI's brand accent and prompt glyph; when no structured transcript exists yet, Chat shows an ANSI-free live screen fallback. Press Enter to queue follow-ups while an agent is running (the primary button shows **Interrupt** when the composer is empty and switches to **Send** once you type, while `Esc` still interrupts mid-draft), answer permission prompts in an inline live terminal card with zero terminal resize, and write in an IME-safe inline Markdown composer that turns pasted screenshots into thumbnails with `@` references (`@[图片 N]`) tied to a specific passage.

To review code, open a node's read-only **Diff drawer** (`变更 N`, now left of the view switcher) to inspect working-tree or base-branch changes, select lines to annotate, and send every comment back to the agent in one click. Unsent drafts are restored after a restart without pressing Enter.

<table>
  <tr>
    <td width="50%"><img src="./assets/readme/chat-takeover.png" alt="Chat view with a structured conversation timeline and an inline live terminal permission card" width="100%" /></td>
    <td width="50%"><img src="./assets/readme/diff-review.png" alt="Read-only Diff drawer with line-level review annotations ready to send back to the agent" width="100%" /></td>
  </tr>
  <tr>
    <td><sub><strong>Chat | Terminal</strong> — answer permission prompts in an inline terminal card, and write in a live Markdown composer with <code>@</code> image references.</sub></td>
    <td><sub><strong>Diff review</strong> — select lines in the read-only Diff drawer and send annotations straight back to the agent.</sub></td>
  </tr>
</table>

Runs the CLIs you already use—7 built-in presets, custom wrapper aliases (`studio alias add`), or any shell command—each in its own native session with native keys and permission modes intact.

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

<sub>Engineering notes (macOS): v0.6.x benchmarks measured 0.60% kernel CPU for 50 idle agents and 88% smaller app resources; v0.7.x keeps large teams light after quit through on-demand wake and idle auto-sleep (no resident background daemon). v0.7.12 (f452b3c) passes 1,379 automated tests (1 skipped across 159 test files) with check / standards / typecheck gates green and zero electron imports in kernel/CLI bundles; local macOS packaged acceptance passed install smoke 12/12, legacy-issue repro 7/7, idempotent upgrade self-heal, one-click session-conflict release, lifecycle ownership checks, 0.7.11 core regression, and package/host hygiene 14/14 with zero open P0/P1/P2; a real-data v0.7.11 → v0.7.12 in-place upgrade kept all 70 nodes' sessions, messages, reports, and handoffs intact.</sub>

---

## Quick Start

### 1. Download (or run from source)

Grab the latest build from [**GitHub Releases**](https://github.com/Momoyeyu/agent-studio/releases/latest):

- **macOS (Apple Silicon) — v0.7.12**: open `Agent-Studio-0.7.12-arm64.dmg` (123.4 MiB / 129.4 MB) and drag **Agent Studio** to **Applications**. Builds aren't notarized yet; if Gatekeeper blocks the first launch, run `xattr -cr "/Applications/Agent Studio.app"`.
- **Windows 11 (x64)**: v0.6.3 remains the latest Windows build (`Agent-Studio-Setup-0.6.3-x64.exe` on the Releases page); the new build follows. If SmartScreen warns about an unsigned build, choose **More info → Run anyway**.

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
  <sub><strong>Settings</strong> (<code>Cmd/Ctrl+,</code>) — six searchable sections for aliases, shortcuts, startup recovery, and idle auto-sleep, without pausing running agents.</sub>
</p>

### 3. Give your first agent a goal

Create a task—your first node starts as a `worker`—and send it a goal:

```text
/agent-studio Recruit a dev-leader (codex, full-access) with two workers (frontend, backend) in isolated git worktrees (--worktree), plus an independent reviewer (claude). Keep yourself focused on alignment and final review; post milestones or decisions to me with studio report --user.
```

Running two efforts at once? Click **新建顶层 Agent** in the sidebar (or run `studio recruit --root --name research-scout`) to add a parallel top-level agent.

Bringing an existing session? Paste its ID into **Session ID（可选）** when creating a task or recruiting a member (`claude --resume <id>`, `codex resume <id>`, `kimi --session <id>`, `agy --conversation <id>`).

## When not to use it

Editing two lines of config, or looking for a built-in code editor and cloud-triggered bots? A single CLI or a full agent IDE is a better fit. Reach for Agent Studio when a goal needs several CLIs working in parallel under a clear chain of command—entirely on your own machine.

Local-first · No account required · MIT licensed.

---

## `studio` CLI

Available on `PATH` inside every Agent Studio terminal. Every command accepts `--json`; `<target>` accepts `<id>`, `@<id>`, `<name>`, `@<name>`, `self`, `parent`, or `children`.

| Command | Action |
| --- | --- |
| `studio whoami` / `tree` / `list-presets` | Inspect your identity, the live org forest, and available CLI presets |
| `studio tasks [--json]` | List tasks in the current project: node counts, unread counts, waiting prompts, and latest reports |
| `studio recruit --name <n> [--parent <t> \| --root] [--preset <p>] [--model <m>] [--mode <mode>] [--cwd <dir> \| --worktree [--base <ref>]] [--command "<cmd>"] [--brief "<text>"] [--no-start]` | Spawn a child under yourself or `--parent`, or a top-level peer with `--root`; `--worktree` creates an isolated git worktree + branch |
| `studio send <target> [message...] [--stdin] [--interrupt]` | Deliver a message to any node (queued while the user is typing) |
| `studio report [--to <target>] [message...] [--stdin]` | Report a concise summary to your leader (default: `parent`) |
| `studio report --user [--title <title>] [markdown...] [--stdin]` | Pin a milestone or decision card to the user's Key Reports panel |
| `studio inbox` | Read recent messages sent to you and mark them read |
| `studio status [target]` / `peek <target> [--lines 60]` | Check status & pending prompts, or read a bounded terminal screen (`peek` alias: `tail`) |
| `studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"] [--note "..."]` | Answer a node's TUI prompt or clarification question |
| `studio keys <target> <key...> [--delay 90] [--note "..."]` | Send keystrokes or chords (`enter`, `esc`, `ctrl+c`, `"ctrl+x ctrl+s"`, ...) |
| `studio escalate <target> [reason...] [--stdin]` | Hand a node's pending prompt to the desktop user with a reason |
| `studio interrupt <target> [--message "..."]` | Stop drift with each CLI's native steer/interrupt (e.g. `Ctrl+S`/`Enter` steer on Kimi/Qwen Code, `Esc`/double `Esc` on others), optionally with a course correction |
| `studio handoff [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."]` | Hand your own session off to a fresh context (optionally another CLI) |
| `studio switch <target> [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."] [--no-handoff]` | Hand off a descendant session to a fresh context or another CLI |
| `studio move <target> --parent <new-parent> \| --root` | Reparent a node/subtree or promote it to top-level (alias: `reparent`); sibling-order flags were removed—the sidebar is alphabetically ordered |
| `studio start <t>` / `restart <t>` / `rename <t> <new-name>` / `delete <t> [--recursive]` | Manage node lifecycle (`restart` resumes the same CLI, mode, and session); the legacy `stop` subcommand was removed—use `studio restart` or let idle auto-sleep handle it |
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
