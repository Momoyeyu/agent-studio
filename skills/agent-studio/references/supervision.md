# Supervision, Escalation & Troubleshooting

Guidance for leaders coordinating multi-node teams. Treat these as judgment aids, not rigid rules.

## Delegating without losing alignment

- **Anchor on the human's intent.** Before splitting work, be clear on the actual goal, constraints, and non-goals. Most drift comes from subtasks that quietly optimize the wrong thing.
- **Partition by ownership.** Give parallel workers disjoint files, modules, or phases (e.g. kernel vs. UI vs. read-only audit) so they don't overwrite each other's in-flight edits. State explicitly which files each worker owns and which are off-limits.
- **Write outcome-oriented briefs.** Include context, scope, owned paths, interfaces to preserve, and how to verify. Avoid prescribing every command — let the worker adapt to what it finds.
- **Match team size to the work.** Recruit workers for independent, non-blocking workstreams. For small or tightly coupled changes, doing it directly is often faster and cleaner than coordinating a subtree.
- **Use independent review when it matters.** For risky refactors, correctness-sensitive logic, or security boundaries, recruit a dedicated reviewer that didn't write the code.

## Supervising with a lean context

- **Check status before asking questions.** `studio status children` shows liveness, unread messages, and whether a node is waiting on a terminal interaction.
- **Peek instead of requesting transcripts.** `studio peek <worker> --lines 30` lets you inspect progress, errors, or prompts directly without flooding your context (or the worker's) with logs.
- **Course-correct early.** If a worker heads down the wrong path, `studio interrupt <worker> --message "<concise correction>"` stops wasted work sooner than waiting for a final report.
- **Synthesize upstream.** When reporting to your leader or the user, distill outcomes, verification, risks, and decisions — not raw terminal output.

## Answering worker prompts vs. escalating to the user

CLI agents frequently pause on terminal interactions: workspace trust dialogs, migration notices, permission approvals, login prompts, clarifying questions, or modals. Agent Studio detects these and surfaces them in `studio status`.

Use your judgment about **who should decide**:

**Usually fine to handle yourself (`respond` / `keys`)** when the choice is routine, reversible, and already aligned with the task the human authorized:
- Dismissing an informational notice or migration prompt that blocks startup.
- Picking an option the brief or user already specified (e.g. "choose the existing config").
- Approving ordinary, in-scope edits inside the authorized workspace when the node is running in a normal permission mode.

**Usually better to escalate (`studio escalate <target> "<reason>"`)** when the choice is consequential, sensitive, or genuinely ambiguous:
- Logging in, entering credentials or API keys, or granting access to external accounts.
- Elevating privileges beyond what the task implies (e.g. bypassing sandbox protections, disabling security checks).
- Hard-to-reverse or outward-facing actions (deleting data, force-pushing, publishing, purchasing, accepting legal terms).
- Open design or product tradeoffs where reasonable people would choose differently.

When torn between guessing on a consequential prompt and escalating, escalate with a **clear recommendation** so the user can confirm in one step. While waiting on the user, keep independent workstreams moving.

### Safe interaction loop

1. **Read first**: `studio peek <target>` to see the exact screen and options.
2. **Act minimally**: use `studio respond` for text answers or `studio keys` for menu navigation / single-key confirmations. Avoid sending extra keystrokes "just in case".
3. **Verify**: `studio peek <target>` or `studio status <target>` again to confirm the prompt cleared and the agent resumed. Never fire blind repeated `enter` presses into an unseen screen.

## Unblocking & recovery

- **Idle worker, no report**: `peek` to see whether it is waiting on an undetected prompt, stuck in a retry loop, or finished without reporting. Nudge with `studio send` or answer/escalate the prompt.
- **Worker drifting or looping**: `studio interrupt <target> --message "..."` with a specific correction; if the session state is too tangled, stop the node, re-brief cleanly, and `studio start <target>`.
- **Exited or crashed node**: check the tail with `studio peek <target>` for the error (missing CLI, bad flags, wrong `cwd`), fix the underlying cause, then restart.
- **Restructuring**: use `studio move` to reparent a subtree under a more appropriate leader, or `studio delete --recursive` to retire a finished branch.
