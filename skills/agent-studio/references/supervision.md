# Supervision, Escalation & Troubleshooting

Guidance for coordinating child nodes when you scale out, while keeping your own context lean.

## Scaling elastically and writing briefs

- **Start as a worker; recruit when parallelism or context justifies it.** Do straightforward edits, tests, and investigations yourself when they fit in your context. Recruit children when splitting clearly shortens the critical path or when a single context can no longer reliably hold dependencies and state — weigh coordination and synthesis overhead, and don't split across unclear interfaces just to keep nodes busy.
- **Pipeline independent items.** When handling multiple independent asks, let finished items move straight into verification or packaging while the next item is being implemented; serialize only where items genuinely share files or an integration branch.
- **Verify and synthesize yourself.** Execution can be delegated, but final verification and synthesis stay with the coordinating node — check integrated work against the user's goal rather than passing child reports through unverified.
- **Anchor on the human's intent.** Before splitting work, be clear on the actual goal, constraints, non-goals, and how the human wants to be updated.
- **Use a self-contained 5-part brief.** Each child starts with a blank context. Include:
  1. **Goal**: the outcome and why it matters.
  2. **Inputs & Context**: file paths, modules, constraints, and prior conclusions.
  3. **Scope & Non-goals**: what to change and what to leave untouched.
  4. **Verification**: exact commands or tests that define "done".
  5. **Integration**: owned paths, branch/worktree boundaries, and how to report back.
- **Partition by ownership.** Give parallel children disjoint files/modules (e.g. kernel vs. renderer, or `src/` vs. `tests/`) and freeze shared interfaces before fanning out. Use `studio recruit --root` for top-level independent streams in the same Task.
- **Collapse back when done.** Once children deliver and their results are integrated, resume working directly rather than keeping a permanent hierarchy. Leave finished nodes available if follow-up verification is likely, rather than deleting them just to tidy the tree.

## Supervising with a lean context

- **Check status before asking questions.** `studio status children` shows liveness, unread messages, and whether a node is waiting on a terminal interaction.
- **Peek instead of requesting transcripts.** `studio peek <worker> --lines 30` lets you inspect progress, errors, or prompts without flooding your context (or the worker's) with logs.
- **Let peers coordinate directly.** Do not act as a relay between siblings. Reply to incoming messages only when action is needed (never send ACKs). Step in to resolve cross-stream conflicts, unblock dependencies, or course-correct drift (`studio interrupt <worker> --message "<concise correction>"`).
- **Gate what reaches the human.** Synthesize child reports. Terminal stdout does not reach the human's Reports panel: a worker asked directly by the human must post its own answer via `studio report --user` even mid-task. Post `studio report --user` only for: (1) a genuine decision/blocker needing the human, as a dedicated card with options and an explicit recommendation (never a footnote in a completion card), (2) one consolidated final completion card when the human asked to be notified, or (3) letting a directly-asked worker answer the human's direct question itself. Never forward raw worker reports, routine progress, or unrequested completion summaries to `--user`.

## Answering worker prompts vs. escalating to the user

CLI agents frequently pause on terminal interactions: workspace trust dialogs, migration notices, permission approvals, login prompts, clarifying questions, or modals. Agent Studio detects these and surfaces them in `studio status`.

**Usually fine to handle yourself (`respond` / `keys`)** when the choice is routine, reversible, and already aligned with the task the human authorized:
- Dismissing an informational notice or migration prompt that blocks startup.
- Picking an option the brief or user already specified.
- Resolving minor wording/naming or implementation ambiguities that have an obvious default.
- Approving ordinary, in-scope edits inside the authorized workspace.

**Usually better to escalate (`studio escalate <target> "<reason>"` or `studio report --user`)** when the choice is consequential, sensitive, or genuinely ambiguous:
- Logging in, entering credentials or API keys, or granting access to external accounts.
- Elevating privileges beyond what the task implies.
- Hard-to-reverse or outward-facing actions (deleting data, force-pushing, publishing, purchasing).
- Open product/design tradeoffs where reasonable people would choose differently.

When escalating, include a **clear recommendation** so the user can confirm in one step. Keep independent workstreams moving while waiting. Never use native harness tools such as `AskUserQuestion`, `ScheduleWakeup`, or `CronCreate` to ask the human or wait — native dialogs block the node's PTY and prevent team `studio send` / `studio report` delivery; wait for pushed messages instead of polling.

### Safe interaction loop

1. **Read first**: `studio peek <target>` to see the exact screen and options.
2. **Act minimally**: use `studio respond` for text answers or `studio keys` for menu navigation. Avoid extra keystrokes "just in case".
3. **Verify**: `studio peek <target>` or `studio status <target>` to confirm the prompt cleared. Never fire blind repeated `enter` presses.

## Unblocking & recovery

- **Idle worker, no report**: `peek` to see whether it is waiting on a prompt, stuck in a retry loop, or finished without reporting. Nudge only if it is genuinely stalled.
- **Worker drifting or looping**: `studio interrupt <target> --message "..."` with a specific correction. If a worker's session is too tangled or nearly out of context, hand it off to a fresh session (or another CLI) with `studio switch <target> --preset <preset> --note "current state and next step"` so its progress carries forward.
- **Exited or crashed node**: `studio peek <target>` for the error, fix the cause, then `studio start <target>`.

## Host & session safety

- **Recruit through presets, not session flags.** Use `studio recruit --preset <preset>` (or a user-configured alias). Do not wrap CLIs in custom `--command` launchers, and never inject `CLAUDE_CODE_*`, `--session-id`, `--resume`, or `--no-session-persistence` into a node's command or environment — the kernel assigns fresh session IDs and arbitrates `/clear` and resume.
- **Keep host app restarts out of node PTYs.** Never run `open -a`, desktop launch scripts, or in-place app upgrades from inside an Agent Studio node. Doing so inherits the node's environment (`CLAUDE_CODE_CHILD_SESSION`, `NO_COLOR`, task-scoped variables) into the Electron main process and contaminates every node it supervises. Leave release packaging and desktop upgrades to the human.
