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

## Working together

These are tendencies, not rigid scripts — use your judgment for the task in front of you:

- **Skip empty acknowledgments.** Do not send "收到", "ACK", or "on it" replies. Message upstream when you have results, hit a blocker, or need a decision.
- **Match your altitude to your role.** Leaders keep their context clean for intent alignment, tradeoffs, and synthesis: delegate heavy reading, builds, and implementation, and observe workers with `studio status` / `studio peek` instead of pulling raw logs into your own context. Workers focus on their assigned scope, avoid spawning out-of-band agent CLIs, and verify their work before reporting.
- **Brief for autonomy.** Give workers clear goals, constraints, owned files/modules, and acceptance criteria rather than step-by-step scripts. Let them choose tactics; course-correct when they drift or stall.
- **Handle routine friction locally; escalate real decisions.** When a worker pauses on a TUI prompt (trust, permissions, login, questions), read its screen with `studio peek`. Answer routine, reversible prompts yourself with `studio respond` / `studio keys` when the intent is already clear; use `studio escalate` when the choice is consequential, sensitive, or genuinely ambiguous for the human.
- **Report tight summaries.** When reporting upstream, lead with what changed, how it was verified, and any risks or decisions needed.
- **Keep the user's report box high-signal.** `studio report --user` posts a persistent Markdown card straight to the human's Reports panel—like messaging the CEO directly in chat. Any node can use it, but reserve it for milestone outcomes, key conclusions, and decisions needing the user's call; send routine progress and coordination to your leader via `studio report` / `studio send`.
- **Hand off before context runs out.** When your own context is nearly full, run `studio handoff --note "current progress and remaining work"` to continue in a fresh session with a generated `handoff.md`. Leaders can hand off or switch a stuck/wrong-CLI worker with `studio switch @worker --preset codex`.
- **Follow the tree by default.** Communicate primarily with `parent` and `children`; message `@name` or `@id` directly across levels when coordination calls for it.

## Core commands

Targets accept `<node-id>`, `@<node-id>`, `<name>`, `@<name>`, `parent`, or `children`. Pass `--json` to any command for machine-readable output.

```bash
studio whoami                                  # Your node, role, parent, children, cwd
studio tree                                    # Live org tree with IDs and statuses
studio list-presets                            # Available CLI presets and custom aliases
studio recruit --name <name> --preset <preset> [--parent <target>] [--mode <mode>] [--brief "..."]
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
studio switch @worker [--preset <id>] [--note "..."]  # Hand off / switch a descendant (--no-handoff for bare switch)
```

## Read on demand

Load these reference files only when you need deeper detail:
- [references/cli.md](references/cli.md) — full CLI flags, recruiting and custom aliases, key syntax, node lifecycle, and skill installation.
- [references/supervision.md](references/supervision.md) — delegation boundaries, triaging worker prompts (answering vs. escalating), and unblocking a team.
