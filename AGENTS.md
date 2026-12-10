# AGENTS.md — Agent Studio Engineering Guide

## Project Scope

Agent Studio is an MIT-licensed, AI-native desktop workspace for hierarchical `leader` / `worker` CLI agent teams.

- **License & Clean Room**: MIT (`LICENSE`). Do not copy code from BUSL/proprietary agent orchestrators. Keep all implementation original.
- **No vendor lock-in**: Built-in presets must remain generic public CLIs. Company-specific wrappers belong in user-configured aliases (`base_preset_id` inheritance), never hardcoded in source, docs, or tests.

## Process Boundaries

| Directory | Runtime | Rules |
| --- | --- | --- |
| `src/shared/` | Pure TS (all processes) | Types, IPC channel constants, public CLI capabilities, pure string helpers. No `electron` or `node:*` imports. |
| `src/kernel/` | Plain Node.js 24 child process | SQLite (`node:sqlite`), PTY lifecycle (`@lydell/node-pty`), TUI input writer, Control HTTP/WS server on `127.0.0.1`. Must never import `electron`. |
| `src/cli/` | Plain Node.js 24 (inside agent PTYs) | `studio` CLI over loopback HTTP using bearer tokens. No `electron` imports. |
| `src/main/` | Electron Main (`BaseWindow` + `WebContentsView`) | Window lifecycle, kernel supervision, native dialogs, IPC handlers with sender validation. |
| `src/preload/` | Isolated preload context (CJS) | Narrow `contextBridge` API only. Event subscriptions must return an unsubscribe function. |
| `src/renderer/` | Chromium sandboxed UI (React 19 + Tailwind v4 + xterm.js) | Consume capabilities only via `window.agentStudio` (`src/renderer/src/api.ts`). No direct Node/Electron/Kernel imports. |

## Core Invariants

1. **Zero startup prompt injection**: Starting a node injects only `AGENT_STUDIO_*` env vars and prepends the `studio` shim directory to `PATH`. Orchestration behavior lives in `skills/agent-studio/SKILL.md`.
2. **Hierarchy & roles**: Root is always `leader`. Any node with children is a `leader`. Non-recursive delete refuses nodes with children; root can only be removed by deleting the task.
3. **Git cleanliness**: Every task lives in `<root>/.agent-studio/tasks/<task-id>/`, and `<root>/.agent-studio/.gitignore` contains `*`.
4. **Monotonic terminal offsets**: `PtyManager.offsets` keeps `totalChars` strictly increasing across restarts and disk-log hydration so renderer `baseOffset` deduplication never drops post-restart output.
5. **PTY lifecycle guards**: Async PTY callbacks (`onData`, quiet timers, `onExit`) must verify `this.live.get(nodeId) === entry` before mutating state.
6. **Snapshot hydration**: Renderer state reconciliation tracks per-collection revisions; high-frequency `terminal` events never invalidate metadata snapshots.

## Verification

Run before handing off changes:

```bash
pnpm check
pnpm typecheck
pnpm test
pnpm build
pnpm audit:boundaries
```

- `pnpm test:ci` runs the fixed, deterministic contract suite (pure parsers, protocol/security boundaries, cross-platform CLI argument assembly, SQLite/service invariants) on macOS and Windows in `.github/workflows/ci.yml`. Keep volatile full-screen TUI heuristics, real-timer input-mutex tests, and real-PTY E2E suites out of `test:ci`; run them locally or before releases via `pnpm test`.
- `pnpm audit:boundaries` verifies `out/main/kernel/index.js`, `out/main/cli/studio.js`, and `out/main/chunks/*.js` contain zero `electron` imports.

Integration tests use real SQLite, real PTYs (`tests/fixtures/fake-cli.mjs`), and the real `studio` CLI—do not mock PTYs in end-to-end orchestration tests.
