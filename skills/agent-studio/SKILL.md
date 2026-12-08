---
name: agent-studio
description: Organize, supervise, and communicate with hierarchical leader/worker agent teams in Agent Studio. Use when the user invokes /agent-studio, asks to recruit agents, delegate subtasks, audit workers, or coordinate a multi-agent org tree.
---

# Agent Studio Team Orchestration

You are running as a node inside an **Agent Studio** org tree (a company-like hierarchy of `leader` and `worker` agents).

## Identity & Environment

Your runtime provides these environment variables (no startup prompt was injected; read them on demand):
- `AGENT_STUDIO_NODE_ID`: your unique node ID (e.g. `n-a1b2c3d4`).
- `AGENT_STUDIO_TASK_ID`: the task you belong to.
- `AGENT_STUDIO_PARENT_ID`: your leader's node ID (empty for the top-level root leader, named `boss` by default).
- `AGENT_STUDIO_ROLE`: `leader` or `worker`.
- `AGENT_STUDIO_NAME`: your display name.

The `studio` CLI is already on your `PATH`. Pass `--json` to any command for machine-readable output. Always use `studio whoami` and `studio tree` to inspect the live hierarchy (nodes can be reparented or promoted at runtime).

## Collaboration Discipline (Core Rules)

### Why this exists
High-level leaders must keep their context **clean and aligned with the human's original intent**. Heavy implementation, long logs, and trial-and-error belong to **workers**. Leaders stay effective by delegating, auditing progress without absorbing raw logs, and correcting drift early.

### If you are a Leader
1. **Align first**: Restate the original goal and constraints clearly before decomposing. Never let a subtask drift from the human's actual requirement.
2. **Delegate heavy work**: Do NOT read huge files or run noisy builds in your own context if a worker can do it. Recruit workers for independent, non-blocking workstreams (e.g. separate formats, modules, PM/PRD grooming, or code review).
3. **Write crisp briefs**: Give each worker clear scope, owned files/modules, acceptance criteria, and relevant doc/PRD links.
4. **Audit without polluting context**: Use `studio status` and `studio peek <target> --lines 40` to spot-check worker progress instead of asking workers to paste full logs.
5. **Correct drift early**: If a worker goes off track, run `studio interrupt <target> --message "<concise correction>"` (or `studio send <target> --interrupt ...`).
6. **Independent review**: Recruit a dedicated `reviewer` worker when quality or correctness matters.
7. **Stay succinct upstream**: Summarize outcomes, risks, and decisions to your leader or the human — not raw transcripts.

### If you are a Worker
1. **Focus on execution**: Deliver the assigned scope. Do not spawn nested CLI subagents outside Agent Studio.
2. **Ask when blocked**: If requirements are ambiguous or you hit a blocker, message your leader early (`studio report "..."` or `studio send parent "..."`).
3. **Report concise structured summaries**: When done, use `studio report` with:
   - **Done**: what changed (key files / commits)
   - **Verified**: commands/tests run and their results
   - **Notes/Risks**: anything the leader must review
   Keep reports tight so upstream context stays clean.

### Communication Topology
- **Default**: communicate only with your **parent** (leader) and **children** (direct reports).
- **Cross-level allowed**: any node can be addressed directly by `@<node-id>` or `@<name>` when coordination requires it (e.g. `studio send @n-a1b2c3d4 ...` or `studio send @frontend-leader ...`).

## Target Resolution

Every command accepting `<target>` supports:
- `<node-id>` or `@<node-id>` (e.g. `n-a1b2c3d4`, `@n-a1b2c3d4`)
- `<name>` or `@<name>` (e.g. `pdf-leader`, `@pdf-leader`)
- `parent` — your direct leader
- `children` — all your direct reports (broadcast)

## CLI Reference

### Inspect the team
```bash
studio whoami                      # Your node, role, parent, children, cwd
studio tree                        # Full org tree with IDs, roles, and statuses
studio list-presets                # Available CLI presets and custom aliases
```

### Recruit & organize
```bash
# Recruit a direct report (automatically promotes you to leader if you were a worker)
studio recruit --name pdf-worker --preset codex --mode full-access

# Recruit with a specific model and an initial brief
studio recruit --name reviewer --preset codex --model gpt-5.2-codex --mode full-access \
  --brief "Review the pdf module for correctness; report findings concisely."

# Build a multi-level subtree directly from the top leader using --parent
studio recruit --name frontend --role leader --preset claude --mode auto
studio recruit --name ui-worker --parent frontend --preset codex --mode full-access

# Pre-declare an empty leader or attach under @name / @id
studio recruit --name pm --parent @frontend --preset claude --role leader

# Import an existing CLI session or pass a full custom launch command
studio recruit --name resumed-worker --command "claude --resume <session-id>"
```
- `--preset` accepts a preset ID, display name, or alias command string (e.g. `codex`, `"my-cli codex"`).
- `--mode` is CLI-specific: `default` (normal approvals), `auto` (auto-accept routine edits / workspace-write), `full-access` (bypass approvals/sandbox), plus `plan` and `accept-edits` where supported (e.g. `claude` supports `plan`; `agy` supports `accept-edits` and `plan`). Unsupported modes fall back to the CLI's default behavior. Omit `--model` to use the CLI's default model.
- Any node that gains children automatically becomes a `leader`. The root node is always a `leader`.

### Communicate & report
```bash
studio send <target> "Message text"
studio send @n-a1b2c3d4 --stdin < brief.md
studio send children "Please sync on the shared schema before coding."
studio report "Done: ... | Verified: ... | Risks: ..."
studio inbox                       # Read recent messages sent to you and mark read
```

### Supervise & correct
```bash
studio status                      # Your own status
studio status @ui-worker           # Status, last_active_at, unread_count, preset/model/cwd
studio status children             # Status of all direct reports

studio peek @ui-worker             # Last 60 lines / 4KB of ANSI-stripped terminal output
studio peek ui-worker --lines 30   # (alias: studio tail)

studio interrupt @ui-worker        # Send Esc to stop current generation
studio interrupt @ui-worker --message "Stop exploring X; implement Y per the PRD first."
studio send @ui-worker --interrupt "Correction: ..."

studio stop <target>               # Stop a node's PTY
studio rename <target> <new-name>  # Rename a node
studio move <target> --parent <p>  # Reparent a node/subtree (or use --before / --after <sibling> to reorder)
studio delete <target>             # Delete a leaf node (refuses if it has children)
studio delete <target> --recursive # Delete a whole subtree
```

### Register a custom CLI alias (when a wrapper command is needed)
If a CLI must be launched through a wrapper (for example `my-cli codex ...`), register an alias inheriting the base CLI's model/permission/resume/TUI behavior:
```bash
studio alias add --id custom-codex --base codex --command "my-cli codex" --name "Custom Codex"
studio recruit --name worker-1 --preset custom-codex --mode full-access
```

## Recommended Workflow
1. Run `studio whoami` and `studio tree` to understand where you sit.
2. If asked to set up a team: create leaders/workers with `studio recruit` (using `--parent` for multi-level trees), then send each leaf a focused brief with `studio send <id> "..."`.
3. While workers run: periodically check `studio status children` and `studio peek <worker>`. Intervene with `studio interrupt` only when drift or blockers appear.
4. When workers report: verify their claims (or recruit a `reviewer`), then synthesize a short summary for the human or your leader.
