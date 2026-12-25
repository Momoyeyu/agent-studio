<p align="center">
  <img src="./resources/icon.png" alt="Agent Studio" width="84" />
</p>

<h1 align="center">Agent Studio</h1>

<p align="center">
  <strong>Run a team of coding CLIs from one workspace. Delegate work, read Key Reports, and hand a task to a new session without losing the thread.</strong>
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
    <img src="./assets/readme/workspace-light.png" alt="A checkout team in Agent Studio with pinned tasks, the Agent tree, a conversation, and Key Reports" width="100%" />
  </picture><br/>
  <sub>Left: Leader/Worker team forest &nbsp;·&nbsp; Center: Chat &amp; Terminal views &nbsp;·&nbsp; Right: Key Reports—only milestones and decisions reach you.</sub>
</p>

Give each project its own tasks, each task its own team, and each worker a clear deliverable. Leaders can check progress and resolve routine questions while you review the decisions that need your attention.

| | Typical agent IDEs / desktops | Agent Studio |
| --- | --- | --- |
| **Core focus** | Multi-terminal management &amp; tool integration; orchestration is an add-on (flat session lists or experimental modes) | **Orchestration-first `Leader / Worker` forest** — mid-level leads absorb worker logs, specialists coordinate directly, and adding agents scales output instead of scrollback |
| **Context continuity** | A new session needs background and a current assignment | **Handoff** carries the goal, recent progress and open work into a fresh session. You can trace older sessions on the same node. |
| **Decisions &amp; progress** | Digging through terminal scrollback and tab notifications to find what needs you | **Key Reports** — milestone conclusions and real trade-offs arrive as Markdown cards across one task or the whole project, so you never play messenger |
| **Runtime and review** | A full IDE may include an editor, browser and cloud services | The Tauri desktop shell runs locally, with Chat, Terminal, Diff review and automatic sleep for idle agents. |

---

## 1. Organize the work and the team

Select a task on the left to see its Agent tree in the next pane. Both panes resize and collapse independently. Pin a task for quick access, or drag it to a different project or **Independent tasks**. The move preserves the working directories and sessions.

Archive a task from its row to hide it from both lists. **Undo** restores it immediately. **View archived tasks** takes you to its entry in Settings. Active agents continue working while the task is archived.

A lead can use `studio recruit` to give each worker a directory or an isolated Git worktree. For example, one team can test a checkout fix while another starts work on search. Use `studio recruit --root` to add a peer team. Nodes with children become leaders automatically.

Leaders inspect work with `studio peek`, answer routine prompts with `studio respond`, and redirect a busy worker with `studio interrupt`. Use `studio tasks` to see what needs attention in other tasks. With `studio commands` and `studio command`, a lead can also discover and set a descendant’s native model, reasoning effort (Claude Code, Codex), or Swarm mode (Kimi Code)—or send a guarded slash command straight to its CLI.

```text
◆ product-team          # leader: aligns on goals, reviews diffs, makes the calls
 ├─ ◆ dev-leader        # leader: splits work across worktrees, absorbs worker logs
 │   ├─ ○ kernel-dev    # worker: PTY runtime & studio CLI
 │   └─ ○ desktop-dev   # worker: team tree, Chat view, reports panel
 └─ ○ qa-reviewer       # worker: independent review & real-OS tests
○ research-scout        # top-level worker: explores options in parallel (recruit --root)
```

In Chat view, your prompts stay in right-aligned bubbles while other agents' dispatches and reports arrive as left-aligned cards—click any sender to jump straight to that node—and messages sent by the current agent appear as a lightweight delivery strip (queued / delivered / failed).

Large teams stay light: selecting a dormant or exited node resumes its session automatically (without re-launching a node that just failed during the same visit), and a single **Restart** button in the header and context menu replaces the old Start/Stop pair—restarting in place with the same CLI, permission mode, and session. Reopening the app wakes nodes on demand when you select or message them instead of launching every historical node at once, and fully idle background nodes auto-sleep after ~10 minutes by default (configurable in Settings, with per-node **Keep Awake** / `保持唤醒`). A node never auto-sleeps while it has an unsent draft, a running background command, or a pending interaction. Sleeping and stopped nodes show the same gray stopped status across the sidebar, task rollups, `@` picker, and hover cards, and still wake when you select or message them.

## 2. Read Key Reports across a project

Agents post milestones and decisions with `studio report --user`. Choose the current task or the whole project. The first unread report appears next to a divider. Your reading position is preserved when the pane changes width.

Press `Cmd+.` on macOS or `Ctrl+Shift+.` on Windows to show or hide the panel. Expand it for a wider view, then press `Esc` to dock it. A desktop notification opens the Agent waiting for a decision.

<p align="center">
  <img src="./assets/readme/reports-wide.png" alt="Key Reports with a verification table and a rollout decision" width="960" /><br/>
  <sub><strong>Key Reports</strong> — milestone cards across the current task or the entire project, with unified status dots and needs-decision badges.</sub>
</p>

## 3. Continue work across sessions

Use `studio handoff` to open a fresh session on the same node, or `studio switch @worker --preset codex` to hand a worker’s task to a different CLI. The new session receives a short English prompt. It can use the original goal, latest request, progress, and any pending decision to decide whether to resume work or wait. Include a note for constraints that may be missing from the sampled history.

Open **Node actions → Session history** to find an earlier session, or run `studio history` and then `studio history 2` to locate the sources for entry 2. Each agent can inspect its own history.

The desktop can return one step after an eligible handoff recorded by v0.8.13 or later. This requires the original CLI preset, directory and resumable session. The later conversation and your working files are preserved. Older handoffs and custom startup commands are available for reference only.

<table>
  <tr>
    <td width="45%"><img src="./assets/readme/handoff.png" alt="Handoff from Codex to Claude Code with an optional note" width="100%" /></td>
    <td width="55%"><img src="./assets/readme/session-history.png" alt="Four linked sessions with a return action on the latest handoff" width="100%" /></td>
  </tr>
</table>

## 4. Review and steer in Chat or Terminal

Switch between **Chat** and **Terminal** with `Cmd/Ctrl+Shift+J`. Chat groups tool activity by turn, keeps final replies visible and loads earlier messages as you scroll. The terminal stays available for the CLI’s native interface, including interactive prompts.

Select a line range in **Diff** to annotate changes and send the review to an agent. Drafts survive restarts. Git commits and pull requests use a separate action that asks for confirmation.

Type `@` in the composer to search agents, folders, files, and attached images in one picker and insert an explicit reference chip. Chips stay bound to their node or path—following renames, flagging deleted targets, and surviving copy and paste—while plain typed `@name` stays plain text. Each node’s menu also includes a native command panel for checking its CLI launch options and sending slash commands.

<table>
  <tr>
    <td width="50%"><img src="./assets/readme/mention-picker.png" alt="Kimi agent with the Swarm header badge and the unified @ picker listing folders, files, and an attached image" width="100%" /></td>
    <td width="50%"><img src="./assets/readme/native-commands.png" alt="Native command panel showing a Claude Code node's --model and --effort launch options and guarded slash commands" width="100%" /></td>
  </tr>
  <tr>
    <td><sub><strong>Unified <code>@</code> picker</strong> — folders, files, images, and agents in one menu; Kimi nodes show their <code>Swarm</code> state in the header.</sub></td>
    <td><sub><strong>Native commands</strong> — inspect per-node launch options and send guarded slash commands without leaving Studio.</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%"><img src="./assets/readme/chat-takeover.png" alt="Chat view with a structured conversation timeline and an inline live terminal permission card" width="100%" /></td>
    <td width="50%"><img src="./assets/readme/diff-review.png" alt="Read-only Diff drawer with line-level review annotations ready to send back to the agent" width="100%" /></td>
  </tr>
  <tr>
    <td><sub><strong>Chat | Terminal</strong> — answer permission prompts in an inline terminal card, and write in a live Markdown composer with <code>@</code> reference chips for agents, folders, files, and images.</sub></td>
    <td><sub><strong>Diff review</strong> — select lines in the read-only Diff drawer and send annotations straight back to the agent.</sub></td>
  </tr>
</table>

Runs the CLIs you already use—7 built-in presets, custom wrapper aliases (`studio alias add`), or any shell command—each in its own native session with native keys, permission modes, and supported launch options (`--model`, `--effort`, `--swarm`) intact. A confirmed `/model` switch is saved as the node’s launch model and applied on every restart and resume.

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

<sub>The desktop uses Tauri 2, the system webview and a Node.js 24 kernel. The macOS build includes its runtime. Your chosen coding CLI still uses its own login and model configuration.</sub>

---

## Quick Start

### 1. Download (or run from source)

Grab the latest build from [**GitHub Releases**](https://github.com/Momoyeyu/agent-studio/releases/latest):

- **macOS 12+ (Apple Silicon) — v0.9.5**. Open `Agent-Studio-0.9.5-arm64.dmg` (55.8 MiB / 58.5 MB) and launch **Agent Studio Installer** to install into **Applications**. Quit a running copy with `Cmd+Q` first—the installer never force-quits it and continues automatically once it exits. The build is ad hoc signed and has no Apple notarization. Verify the downloaded file against `SHA256SUMS.txt` on the release page.
- **Windows 11 (x64)**. [v0.6.3](https://github.com/Momoyeyu/agent-studio/releases/tag/v0.6.3) is the latest Windows installer. The features described here target the current macOS release.

**From source** requires Node.js 24+, pnpm 10+, Rust and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/Momoyeyu/agent-studio.git
cd agent-studio
pnpm install --frozen-lockfile
pnpm build
pnpm dev
# In another terminal at the repository root
pnpm exec tauri dev
```

### 2. Open it—the `/agent-studio` skill installs itself

Studio installs the `studio` command and the `/agent-studio` Skill on first launch and syncs them on updates. Open **Settings** (`Cmd/Ctrl+,`) to detect, install or update a supported CLI. If Skill sync fails, retry it in **General** or run `studio skill install`. The desktop interface currently uses Chinese.

<p align="center">
  <img src="./assets/readme/settings-fullpage.png" alt="Settings with CLI setup, startup recovery and archived tasks" width="760" /><br/>
  <sub>Search Settings for CLI presets, startup behavior, shortcuts and archived tasks.</sub>
</p>

### 3. Give your first agent a goal

Create a task—your first node starts as a `worker`—and send it a goal:

```text
/agent-studio Recruit an engineering lead with two workers in separate worktrees and an independent reviewer. Have the lead land the shared interface first. Send milestones and decisions with studio report --user.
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
| `studio recruit --name <n> [--parent <t> \| --root] [--preset <p>] [--model <m>] [--effort <level>] [--swarm \| --no-swarm] [--mode <mode>] [--cwd <dir> \| --worktree [--base <ref>]] [--command "<cmd>"] [--brief "<text>"] [--no-start]` | Spawn a child under yourself or `--parent`, or a top-level peer with `--root`; `--worktree` creates an isolated git worktree + branch |
| `studio send <target> [message...] [--stdin] [--interrupt]` | Deliver a message to any node (queued while the user is typing) |
| `studio report [--to <target>] [message...] [--stdin]` | Report a concise summary to your leader (default: `parent`) |
| `studio report --user [--title <title>] [markdown...] [--stdin]` | Pin a milestone or decision card to the user's Key Reports panel |
| `studio inbox` | Read recent messages sent to you and mark them read |
| `studio status [target]` / `peek <target> [--lines 60]` | Check status & pending prompts, or read a bounded terminal screen (`peek` alias: `tail`) |
| `studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"] [--note "..."]` | Answer a node's TUI prompt or clarification question |
| `studio keys <target> <key...> [--delay 90] [--note "..."]` | Send keystrokes or chords (`enter`, `esc`, `ctrl+c`, `"ctrl+x ctrl+s"`, ...) |
| `studio escalate <target> [reason...] [--stdin]` | Hand a node's pending prompt to the desktop user with a reason |
| `studio interrupt <target> [--message "..."]` | Stop drift with each CLI's native steer/interrupt (e.g. `Ctrl+S`/`Enter` steer on Kimi/Qwen Code, `Esc`/double `Esc` on others), optionally with a course correction |
| `studio handoff [--preset <id>] [--model <m>] [--effort <level>] [--swarm \| --no-swarm] [--mode <mode>] [--session-id <id>] [--cwd <dir>] [--note "..."]` | Hand your own session off to a fresh context (optionally another CLI) |
| `studio switch <target> [--preset <id>] [--model <m>] [--effort <level>] [--swarm \| --no-swarm] [--mode <mode>] [--session-id <id>] [--cwd <dir>] [--note "..."] [--no-handoff]` | Hand off a descendant session to a fresh context or another CLI |
| `studio history [--before <seq>] [--limit <n>]` / `studio history <seq>` | Page through this node’s sessions or locate an entry’s source files. |
| `studio commands <target> [--refresh] [--observe]` | Discover a node's native launch options (model, effort, swarm), known slash commands, and commands that may save user defaults |
| `studio command <target> [--allow-persistent] (/command [args...] \| --stdin)` | Send one slash command to a descendant. Put Studio flags first. Use `--stdin` for exact text. Commands that may save defaults require `--allow-persistent`. Exit 3 means the CLI needs a choice. |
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
