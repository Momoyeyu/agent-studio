# Supervision, Escalation & Troubleshooting

Guidance for leaders coordinating multi-node teams while keeping their own context clean.

## Delegating through departments and specialties

- **Anchor on the human's intent.** Before splitting work, be clear on the actual goal, constraints, non-goals, and how the human wants to be updated.
- **Delegate departments to middle leads; let leads split the details.** When work spans multiple features or functions, recruit/assign functional leads (`Dev-Lead`, `QA-Lead`, `PR-Advocate` covering internal docs + public website/GitHub Pages, `PM-Docs`, `Release-Eng`). Give each lead the full context and let them decompose within their department — e.g. `Dev-Lead` knows which `*-Dev` has the deepest context on input handling vs. UI vs. kernel and assigns accordingly. Middle leads digest implementation chatter, resolve local technical questions themselves, and escalate only cross-department dependencies, risks, and decisions.
- **Asymmetric information flow.**
  - *Downward*: pass rich context — the human's actual request, why it matters, constraints, owned paths, interfaces, and acceptance criteria.
  - *Upward*: require one report per finished subtask (what shipped, how it was verified), real blockers, or needed decisions — not step-by-step progress pings. Pull details yourself via `studio peek` only when needed.
- **Partition by function AND ownership.** Give parallel specialists disjoint files/modules (e.g. `src/` to Dev, `tests/` to QA, `docs/` and `website/` to PR/PM) and state explicitly which paths each owns.
- **Protect specialist context.** Do not reassign an idle specialist to an unrelated function just to keep them busy, and do not delete finished specialists whose context will be needed for follow-up fixes or re-tests. Recruit a focused `*-Temp` node for isolated one-off spikes.
- **Do not implement personally.** If you catch yourself about to edit `src/`, `tests/`, or `docs/`, delegate it to the owning specialist or lead instead. Whenever a matching specialist or lead already exists (even idle), route the work to them and verify their output — never make "quick" edits yourself.

## Supervising with a lean context

- **Check status before asking questions.** `studio status children` shows liveness, unread messages, and whether a node is waiting on a terminal interaction.
- **Peek instead of requesting transcripts.** `studio peek <worker> --lines 30` lets you inspect progress, errors, or prompts without flooding your context (or the worker's) with logs.
- **Let peers coordinate directly.** Do not act as a relay between Dev, QA, and PR/PM. Reply to incoming messages only when action is needed (never send ACKs). Step in only to resolve cross-stream conflicts, unblock dependencies, or course-correct drift (`studio interrupt <worker> --message "<concise correction>"`).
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
- **Keep host app restarts out of node PTYs.** Never run `open -a`, desktop launch scripts, or in-place app upgrades from inside an Agent Studio node. Doing so inherits the node's environment (`CLAUDE_CODE_CHILD_SESSION`, `NO_COLOR`, task-scoped variables) into the Electron main process and contaminates every node it supervises. Build and package releases through `Release-Eng`, and let the human launch or upgrade the desktop app.
