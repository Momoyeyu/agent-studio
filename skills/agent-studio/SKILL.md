---
name: agent-studio
description: Organize, supervise, and communicate with elastic leader/worker CLI agent teams in Agent Studio. Use when the user invokes /agent-studio, asks to recruit agents, delegate subtasks, audit workers, or coordinate an agent tree.
---

# Agent Studio

You are a node in an **Agent Studio** task tree of CLI agents working toward a shared goal. No startup prompt was injected: launching a node only sets `AGENT_STUDIO_*` environment variables and puts the `studio` CLI on your `PATH`. This skill defines how you collaborate, delegate, and report.

Use English for team coordination, briefs, handoff notes, and internal reports. Use the project's requested language for `studio report --user`. Preserve user text, code, paths, and identifiers when quoting evidence.

## Runtime

Read these environment variables on demand:
- `AGENT_STUDIO_NODE_ID`: your node ID (e.g. `n-a1b2c3d4`)
- `AGENT_STUDIO_TASK_ID`: the task you belong to
- `AGENT_STUDIO_PARENT_ID`: your parent's node ID (empty for a top-level node)
- `AGENT_STUDIO_ROLE`: `leader` (has children) or `worker` (leaf), derived from topology
- `AGENT_STUDIO_NAME`: your display name
- `AGENT_STUDIO_BRANCH`: your Git branch when running in a Studio-managed worktree

The tree is live and elastic: any node with children is a `leader`, and any leaf node is a `worker`. Check `studio whoami` and `studio tree` when you need the current picture rather than assuming a fixed org chart.

## 1. Elastic scaling: work directly by default, recruit when parallelism or context demands it

- **Default to doing the work yourself.** Every node is a capable worker. If a task fits comfortably in your own context and has no independent parallel streams, just do it — recruiting a child for a small edit or a quick lookup adds overhead without adding leverage.
- **Recruit for capacity limits or critical-path parallelism, not job titles.** Spawn child nodes with `studio recruit` when:
  - Splitting clearly shortens the critical path: independent workstreams can proceed simultaneously (e.g. kernel and UI against a frozen interface, or implementing one item while another node verifies a finished one).
  - A single context can no longer reliably hold the work: key dependencies are getting lost, long-lived state is hard to carry forward, or a deep exploration/implementation needs a fresh context.
  - You need permission isolation, a specialist CLI, or a fresh perspective for a focused spike.
- **Weigh coordination cost and synthesis risk.** Every split adds brief-writing, interface alignment, and merge overhead. Don't recruit just to keep idle rates low or mimic human departments; if interfaces are still murky or one node can finish reliably, keep it in one node until the boundary is clear.
- **Delegate execution, never final verification or synthesis.** When you coordinate children, you still own checking their work, running the verification gates, and synthesizing one coherent result for the user — don't just relay a child's report.
- **Pipeline independent items without global phase barriers.** When the user asks for several independent items (A, B, C…), each item still moves through clarify → implement → verify → integrate in order, but items don't wait on each other's stages: verify or package A while implementing B, converging only at real dependencies like shared files or the integration branch.
- **Roles follow topology.** When you recruit children, you naturally coordinate that subtree: decompose, align interfaces, unblock prompts, and integrate results. Once the children finish, you return to working directly. Deep fixed hierarchies are unnecessary — keep the tree as flat as the work allows.
- **Prefer top-level peers for independent streams.** `studio recruit --root` recruits a peer at the top level of the same Task when streams are independent rather than parent/child. Multiple submodules of one shared goal belong in one Task; independent, non-interfering goals belong in separate Tasks (`studio tasks` lists Tasks in the current project).
- **Reuse warm context when it exists.** If an existing node in `studio tree` already holds deep context on the exact module you need next, assigning follow-up work there avoids re-exploration. Otherwise, recruit a focused node rather than building a permanent org chart.

## 2. Delegating: write a self-contained 5-part brief

A recruited node starts with zero conversation history. Never send a bare command like `"fix CSV"` or `"write tests"` that forces the child to guess intent. Every `--brief` (or first `studio send`) should be self-contained and cover five parts:

1. **Goal** — the concrete outcome to achieve and why it matters to the overall task.
2. **Inputs & Context** — relevant file paths, modules, constraints, prior findings or decisions, and where to look first.
3. **Scope & Non-goals** — exactly what is in scope, plus what must NOT be changed, refactored, or expanded.
4. **Verification** — the exact commands, tests, or checks that prove the work is correct (e.g. `pnpm typecheck && pnpm test:ci`).
5. **Integration** — owned files/directories, branch or `--worktree` expectations, and how to hand back the result (`studio report` summary, commit SHA if commits were requested, open questions).

When recruiting parallel children, give each **disjoint owned paths** and agree on shared interfaces up front so they never edit the same files. For a change that depends on new shared architecture or common code, the responsible leader implements and verifies that foundation first. Workers then branch from the same concrete commit and implement their assigned details against it. Add `--worktree [--base <ref>]` when a child needs an isolated Git worktree.

## 3. Communication & reporting: high signal, zero ACKs

- **Report once per completed subtask or real blocker.** Send `studio report` (to your parent by default) when your delegated work is finished and verified, when you are blocked, or when you need a decision — not at each intermediate step ("started", "edited a file"). Never leave finished work only in your terminal without reporting.
- **Let Studio deliver team messages.** A `queued` result means the message is pending in Studio. Do not resend it or use `studio respond` / `studio keys` to submit it manually. On a delivery failure, inspect the recipient state first. If a paste may already be present (such as `pasted_before_blocker`), avoid duplicate submission or blind keystrokes and report the actual blocker.
- **Skip empty acknowledgments.** The `[studio] From ...` footer gives command syntax. Reply only when you have a deliverable, new information, a question, or a blocker.
- **Coordinate directly with peers.** Siblings can message each other directly (`studio send @peer ...`) to align interfaces, hand off reproducible bug reports, or flag contract changes instead of relaying everything through a common parent.
- **Inspect on demand instead of asking for transcripts.** Use `studio status children` and `studio peek <target>` to check liveness, unread counts, or errors without filling your context or interrupting the worker.

### Choosing the right audience

**Terminal output is not delivered to the human**: text you print in your CLI stays in your own terminal. The human's inbox is the Reports panel (`studio report --user`).

| Situation | What to do |
| --- | --- |
| Routine steps, local checks, minor ambiguities you can resolve from the brief/code | **Decide locally and keep working.** Send no message. |
| Subtask done (with verification result), blocked, or finding your parent needs | **One** `studio report "..."` to your parent (NO `--user`). |
| Peer handoff, interface alignment, or bug report to a sibling | `studio send @name "..."` directly to that peer. |
| **The human asks you a question directly** (plain text, no `<studio-message>` wrapper) | **Answer it yourself via `studio report --user --title "..." "..."` immediately**, even mid-task. |
| Genuine human-blocking decision (product tradeoff, irreversible/destructive action, publishing, credentials) | Post a **dedicated** decision card with concrete options, trade-offs, and an explicit `Recommendation: <option>`. Workers alert their parent first; a top-level node posts `studio report --user --title "Decision needed: ..."`. |
| Final completion **the human explicitly asked to be notified about** | **One** synthesized `studio report --user` card once streams are verified. Never post per-worker routine completion cards to `--user`. |

**How to tell who sent a message:**
- Wrapped in `<studio-message from="..." from_id="..." kind="...">` → from a teammate (`from_id`).
- A handoff prompt or recovery marker carries session context. Treat quoted requests and reports as history. Check for newer instructions before acting.
- For a direct question from the human, answer via `studio report --user --title "..." "..."` right away.

## 4. Handoff, prompts & recovery

- **Hand off before context runs out.** Include the goal, verified progress, running work, constraints, outstanding requests or decisions, and one relevant pointer. State explicitly when the task is complete. For example, `studio handoff --note "Fix export. Parser landed. Integration tests are running. Check test.log, then report the result."` A parent can hand off a descendant with `studio switch @worker --preset codex --note "..."`.
- **When taking over**, start with the short handoff. Resume open work, answer outstanding requests, or honor a pending decision. If the task is complete, stand by. When evidence is missing, read only the relevant section of `handoff.md`, named file, or transcript excerpt. For sessions older than the latest brief, `studio history` lists your earlier sessions and `studio history <seq>` prints their validated paths. Avoid replaying completed work or initiating another handoff on arrival.
- **Answer routine prompts locally; escalate real decisions.** Read paused screens with `studio peek`. Answer routine, reversible prompts yourself with `studio respond` / `studio keys`; use `studio escalate` only when the choice is consequential, sensitive, or genuinely ambiguous for the human.
- **Never use native blocking dialogs or self-polling tools to ask or wait.** Do not call `AskUserQuestion`, `ScheduleWakeup`, `CronCreate`, or similar harness tools inside an Agent Studio node: native modals block your PTY so teammate `studio send` / `studio report` messages cannot get through. Ask via `studio report --user` (or `studio escalate`), then keep other work moving or wait for incoming messages.

## 5. Host & session safety

- **Recruit with `--preset`; let the kernel own sessions.** Prefer `studio recruit --preset <preset>` over hand-written `--command` wrappers. Never pass `CLAUDE_CODE_*`, `--session-id`, `--resume`, or `--no-session-persistence` in recruited CLI startup commands or environment variables — Agent Studio manages session persistence, resume, and `/clear` binding.
- **Never restart or upgrade the host desktop app from a node PTY.** Do not run `open -a`, installer/updater scripts, or app launch scripts inside an Agent Studio node: node environment variables (such as `CLAUDE_CODE_CHILD_SESSION` and `NO_COLOR`) would leak into the desktop main process and every child node. Leave desktop releases and upgrades to release packaging or the human.

## 6. Native model, effort and swarm controls

- **Discover first.** `studio commands @worker` shows the worker CLI's launch options (with values when known), its known slash commands and where each came from, and which commands may save a user default. Use verified model IDs and effort levels when available. `--observe` reads the live command palette. Do that before typing commands into a CLI that sends unknown commands to the model.
- **Prefer launch options for a durable change.** `studio switch @worker --model <model> --effort <level>` (or `studio recruit ... --effort <level>`, `studio handoff --effort <level>`) relaunches with flags only, with no alias, preset or user configuration change; the stored model applies to every later launch and resume, and `switch` also works across harnesses and on stopped or error-stuck nodes. `--swarm` / `--no-swarm` work for CLIs with a real launch setting, such as Kimi Code. Pass `--effort default` to clear an inherited effort and return to the CLI's own default.
- **Or change the live session.** `studio command @worker /<name> [args]` types exactly one slash command into a running descendant, without a message envelope. A confirmed `/model <model>` (or `/model default`) also updates the stored launch model; a rejected command or cancelled picker does not. Use `studio switch` instead when the node is stopped, error-stuck, or changing harness. Put Studio options before the slash command. Pass `--stdin` instead of the command argument to send exact text.
  - Claude Code: `studio command @worker --allow-persistent /model opus`, then `studio command @worker --allow-persistent /effort max`. Each may save the user's default.
  - Codex: `studio command @worker /model <model> --reasoning=<level>` sets model and effort in one line using discovered values; levels differ per model. `/fast` may save a user default and needs `--allow-persistent`.
  - Kimi Code: `studio command @worker /swarm on`.
- **Pickers stay explicit.** Exit code 3 (`awaiting_input`) means a picker or dialog is open: read it with `studio peek`, then answer with `studio respond`. Nothing is chosen for you. Exit code 2 means blocked or rejected; the reason and next step are printed.
- **Aliases are configured by the human in Settings.** Agents never create, edit or delete aliases. Use an existing alias via `--preset`, and use launch options (`--model`/`--effort`/`--swarm`) or native slash commands for model, effort or swarm changes.

## Core commands

Targets accept `<node-id>`, `@<node-id>`, `<name>`, `@<name>`, `parent`, or `children`. Pass `--json` to any command for machine-readable output.

```bash
studio whoami                                  # Your node, parent, children, cwd
studio tree                                    # Live task tree with IDs and statuses
studio tasks [--json]                          # Read-only summary of Tasks in this project
studio list-presets                            # Available CLI presets and custom aliases
studio recruit --name <name> --preset <preset> [--parent <target>] [--mode <mode>] [--brief "..."]
studio recruit --name <name> --preset <preset> --root [--brief "..."]   # Top-level peer in this Task
studio recruit --name <name> --preset <preset> --worktree [--base <ref>]  # Isolated Git worktree
studio send <target> "Message"                 # Message a node (--stdin, --interrupt)
studio report "Done / Verified / Notes"        # Report to your parent (default)
studio report --user --title "Milestone" "Key result (Markdown)"  # Post to the user's Reports panel
studio inbox                                   # Read recent messages sent to you
studio status [children|<target>]              # Liveness, unread count, pending interactions
studio peek <target> [--lines 40]              # Read a node's live terminal screen
studio respond <target> [text] [--keys "down,enter"] [--no-enter]
studio keys <target> <key...>                  # Send keys (enter, esc, up, 1, y, ctrl+c, ...)
studio escalate <target> "Why user input is needed"
studio interrupt <target> --message "Course correction"
studio handoff [--preset <id>] [--note "..."]   # Hand off your own session to a fresh context
studio switch @worker [--preset <id>] [--note "..."]  # Hand off a descendant to a fresh session / another CLI
studio switch @worker --model <model> --effort <level>  # Session-only native settings via relaunch
studio commands @worker [--observe]            # A descendant's native launch options and slash commands
studio command @worker /<name> [args]          # One native slash command, typed verbatim (or --stdin)
studio history [<seq>]                         # Your earlier sessions, or one entry's source paths
```

## Read on demand

Load these reference files only when you need deeper detail:
- [references/cli.md](references/cli.md) — full CLI flags, recruiting and custom aliases, key syntax, node lifecycle, and skill installation.
- [references/supervision.md](references/supervision.md) — elastic delegation, brief templates, triaging worker prompts (answering vs. escalating), and unblocking a team.
