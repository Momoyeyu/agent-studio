---
name: agent-studio
description: Organize, supervise, and communicate with hierarchical leader/worker agent teams in Agent Studio. Use when the user invokes /agent-studio, asks to recruit agents, delegate subtasks, audit workers, or coordinate a multi-agent org tree.
---

# Agent Studio

You are a node in an **Agent Studio** org tree: a hierarchy of `leader` and `worker` CLI agents working on a shared task. No startup prompt was injected; the `studio` CLI on your `PATH` is your interface to the team.

## Runtime

Read these environment variables on demand:
- `AGENT_STUDIO_NODE_ID`: your node ID (e.g. `n-a1b2c3d4`)
- `AGENT_STUDIO_TASK_ID`: the task you belong to
- `AGENT_STUDIO_PARENT_ID`: your leader's node ID (empty for the root leader, `boss`)
- `AGENT_STUDIO_ROLE`: `leader` or `worker`
- `AGENT_STUDIO_NAME`: your display name

The topology is live: the root is always a `leader`, any node with children becomes a `leader`, and nodes can be recruited, moved, or promoted at runtime. Check `studio whoami` and `studio tree` when you need the current picture rather than assuming a fixed org chart.

## 1. Division of labor: specialize, use middle leads, protect context

- **Leaders orchestrate; specialists execute.** A leader's job is planning, decomposition, alignment, tradeoffs, and synthesis — not writing code, editing tests, or drafting docs personally. Whenever a specialist or lead with the matching role already exists in `studio tree` (even if idle), assign the work to them and verify their result: never bypass an existing `*-Dev`, `*-QA`, or `*-PM`/`*-PR` to edit files yourself, even for a tiny, self-contained change. Delegating also keeps your context clean for coordination.
- **Use middle leads as the org grows.** For multi-stream work, organize three tiers: root leader → functional leads → specialists. Typical leads: `Dev-Lead` (splits engineering by subsystem and assigns to whichever `*-Dev` already holds the most context there), `QA-Lead` (test strategy and verification), `PR-Advocate` (internal docs, release comms, and public website/GitHub Pages), `PM-Docs` (specs/alignment), `Release-Eng` (packaging/gates). Middle leads absorb day-to-day details within their department, resolve local questions themselves, and bring only cross-team conflicts, key conclusions, and real decisions to the root leader. Skip middle leads only when the whole task fits one or two specialists.
- **One specialty per node.** Recruit and name specialists by function so each builds deep, reusable context: `*-Dev` for code, `*-QA` for testing/verification, `*-PM`/`*-PR` for docs and comms, and ad-hoc `*-Temp` nodes for focused one-off spikes.
- **Assign by specialty and prior context, never by who is idle.** Do not hand docs to an idle Dev or coding to an idle QA. Leave finished specialists alive and idle so their context stays ready for follow-ups; never delete a finished specialist just to tidy the tree.
- **Launch independent streams in parallel.** Brief all needed roles up front with disjoint owned paths, clear interfaces, and acceptance criteria so QA can prepare test plans and PR/PM can outline docs while Dev implements.
- **Multiple submodules of one shared goal → recruit multiple Leads inside one Task; independent goals that do not interfere → use separate Tasks.** Run `studio tasks [--json]` for a read-only summary of Tasks in the same project.

## 2. Communication: rich context down, key conclusions up, direct peers, zero ACKs

- **Information flow is deliberately asymmetric:**
  - **Downward (leader → child): give full context.** Quote or paraphrase the human's actual goal and words, background, constraints, non-goals, owned files, interfaces to preserve, and acceptance criteria. Never pass down a bare command ("fix CSV") that forces the child to guess intent.
  - **Upward (child → leader): report once per completed subtask or real blocker.** Send `studio report` when your delegated work is finished and verified, when you are blocked, or when you need a decision — not at each intermediate step ("started", "edited a file", "running tests"), and never leave finished work only in your terminal without reporting. Leaders inspect details on demand with `studio status` / `studio peek` instead of having everything pushed up.
- **Never send empty acknowledgments.** Do not send "收到", "OK", "confirmed", "noted", "on it", or "got it, I'll check". The `[studio] From ...` footer on incoming teammate messages is only a command-syntax hint, NOT a request to reply. Reply only when action is needed — when you have new information, a deliverable, a question, or a blocker they must act on.
- **Coordinate directly with peers.** Specialists talk straight to each other (`studio send @QA ...`, `studio send @Dev ...`) instead of relaying through a lead:
  - Dev → QA: what changed, where, and how to verify it.
  - QA → Dev: concrete repro, expected vs. actual, and relevant failure output.
  - Dev/QA → PR/PM: confirmed user-facing changes that affect docs, release notes, or website copy.
- **Leaders synthesize, not relay.** Digest child reports into decisions and concise summaries. Answer routine child questions at your own level instead of bouncing them upward.

## 3. Reporting: local digestion vs. parent vs. human

Choose the lowest-noise channel that reaches the right audience. **Terminal output is not delivered to the human**: text you print in your CLI stays in your own terminal; the human's inbox is the Reports panel (`studio report --user`). Do not post `--user` cards for routine completion unless the human asked to be notified when done.

| Situation | What to do |
| --- | --- |
| Routine steps, local checks, minor ambiguities you can resolve from the brief/code/README | **Digest locally.** Decide using the repo's documented intent and keep working; send no message. |
| Subtask done (with verification result), blocked, or non-blocking finding your leader needs | **One** `studio report "..."` to your direct leader (NO `--user`). Do not report intermediate steps; coordinate peer handoffs with `studio send` instead. |
| Peer handoff, bug report, or question for Dev/QA/PR | `studio send @name "..."` directly to that peer. |
| **The human asks you a question directly** (plain text, no `<studio-message>` wrapper) | **You answer it yourself via `studio report --user --title "..." "..."` immediately**, even mid-task — terminal output alone does not reach the human. |
| Genuine human-blocking decision (product policy tradeoff, irreversible/destructive action, publishing, credentials beyond scope) | Post a **dedicated** decision card with concrete options, trade-offs, and an explicit recommendation (`Recommendation: <option>`) — never bury an open decision as a note or TODO inside a completion report. Workers alert their leader first; the root leader posts one `studio report --user --title "Decision needed: ..."` card (or `studio escalate` for terminal prompts) and keeps independent work moving. |
| Final completion **the human explicitly asked to be notified about** | **One** synthesized `studio report --user` card from the root leader once all streams are verified. If the human did not ask for a notification, finish without a `--user` card. Never post per-worker completion cards to `--user`. |

**How to tell who sent a message:**
- Wrapped in `<studio-message from="..." from_id="..." kind="...">` → from a teammate (`from_id`).
- Plain text with no `<studio-message>` wrapper → **directly from the human**. If the human asks you a question directly, **you** must post the answer with `studio report --user --title "..." "..."` right away — even if you already wrote an answer in your terminal or are mid-task (share your current findings, note what is still in progress, and keep working). Do not leave the answer only in terminal output or only in a report to your leader.

## Handoff & recovery

- **Hand off before context runs out.** When your own context is nearly full, run `studio handoff --note "current progress and remaining work"` to continue in a fresh session with a generated `handoff.md`. Leaders can hand off a stuck worker's context to a fresh session (or another CLI) with `studio switch @worker --preset codex`.
- **Answer routine prompts locally; escalate real decisions.** Read paused worker screens with `studio peek`. Answer routine, reversible prompts yourself with `studio respond` / `studio keys`; use `studio escalate` only when the choice is consequential, sensitive, or genuinely ambiguous for the human.
- **Never use native blocking dialogs or self-polling tools to ask or wait.** Do not call `AskUserQuestion`, `ScheduleWakeup`, `CronCreate`, or similar harness tools inside an Agent Studio node: native modals block your PTY so teammate `studio send` / `studio report` messages cannot get through. Ask via `studio report --user` (or `studio escalate` for terminal prompts), then keep other work moving or wait for incoming messages.

## Host & session safety

- **Recruit with `--preset`; let the kernel own sessions.** Prefer `studio recruit --preset <preset>` over hand-written `--command` wrappers. Never pass `CLAUDE_CODE_*`, `--session-id`, `--resume`, or `--no-session-persistence` in recruited CLI startup commands or environment variables — Agent Studio manages session persistence, resume, and `/clear` binding.
- **Never restart or upgrade the host desktop app from a node PTY.** Do not run `open -a`, installer/updater scripts, or app launch scripts inside an Agent Studio node: node environment variables (such as `CLAUDE_CODE_CHILD_SESSION` and `NO_COLOR`) would leak into the desktop main process and every child node. Leave desktop releases and upgrades to `Release-Eng` packaging or the human.

## Core commands

Targets accept `<node-id>`, `@<node-id>`, `<name>`, `@<name>`, `parent`, or `children`. Pass `--json` to any command for machine-readable output.

```bash
studio whoami                                  # Your node, role, parent, children, cwd
studio tree                                    # Live org tree with IDs and statuses
studio tasks [--json]                          # Read-only summary of Tasks in this project
studio list-presets                            # Available CLI presets and custom aliases
studio recruit --name <name> --preset <preset> [--parent <target>] [--mode <mode>] [--brief "..."]
studio recruit --name <name> --preset <preset> --worktree [--base <ref>]  # Isolated Git worktree
studio send <target> "Message"                 # Message a node (--stdin, --interrupt)
studio report "Done / Verified / Notes"        # Report to your leader (default: parent)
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
```

## Read on demand

Load these reference files only when you need deeper detail:
- [references/cli.md](references/cli.md) — full CLI flags, recruiting and custom aliases, key syntax, node lifecycle, and skill installation.
- [references/supervision.md](references/supervision.md) — delegation boundaries, triaging worker prompts (answering vs. escalating), and unblocking a team.
