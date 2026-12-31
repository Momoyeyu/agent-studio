# AGENTS.md — Agent Studio Engineering Guide

## Project Scope

Agent Studio is an MIT-licensed, AI-native desktop workspace for hierarchical `leader` / `worker` CLI agent teams.

Use English for project work, including internal reports, handoff notes, briefs, and team messages. Use Chinese only for the title and body of `studio report --user`. Preserve original user content, localized interface strings, and quoted evidence.

- **License & Clean Room**: MIT (`LICENSE`). Do not copy code from BUSL/proprietary agent orchestrators. Keep all implementation original.
- **No vendor lock-in**: Built-in presets must remain generic public CLIs. Company-specific wrappers belong in user-configured aliases (`base_preset_id` inheritance), never hardcoded in source, docs, or tests.

## Process Boundaries

| Directory | Runtime | Rules |
| --- | --- | --- |
| `src/shared/` | Pure TS (all processes) | Types, IPC channel constants, public CLI capabilities, pure string helpers. No `electron` or `node:*` imports. |
| `src/kernel/` | Plain Node.js 24 child process | SQLite (`node:sqlite`), PTY lifecycle (`@lydell/node-pty`), TUI input writer, Control HTTP/WS server on `127.0.0.1`. Must never import `electron`. |
| `src/cli/` | Plain Node.js 24 (inside agent PTYs) | `studio` CLI over loopback HTTP using bearer tokens. No `electron` imports. |
| `src/renderer/` | Sandboxed Tauri WebView UI (React 19 + Tailwind v4 + xterm.js) | Talk to the Kernel directly over loopback HTTP/WS and to the native shell via `src/renderer/src/bridge/` (capabilities via `src/renderer/src/api.ts`, UI primitives via `@/ui`). No direct Node/Electron imports, no `window.agentStudio`, no `src/kernel/` imports. |
| `src-tauri/` | Rust desktop shell (Tauri v2) | Window lifecycle, kernel supervision & crash guardian, native notifications, menus, dialogs. Launches staged `out/main/kernel/index.js` under Node 24. |

## Core Invariants

1. **Zero startup prompt injection**: Starting a node injects only `AGENT_STUDIO_*` env vars and prepends the `studio` shim directory to `PATH`. Orchestration behavior lives in `skills/agent-studio/SKILL.md`.
2. **Hierarchy & roles**: A task is a forest of one or more top-level peer nodes (`studio recruit --root` adds a peer). Every node starts as a `worker`, and `role` is derived purely from topology: any node with children is a `leader`, and losing its last child returns it to `worker`. Non-recursive delete refuses nodes with children, and deleting the last remaining node in a task is refused.
3. **Git cleanliness**: New task storage lives in `<studioHome>/tasks/<task-id>/`, independent of project directories. Existing task storage stays frozen at its original location, protected by the legacy `.agent-studio/.gitignore`.
4. **Monotonic terminal offsets**: `PtyManager.output.offsets` keeps `totalCharOffset` strictly increasing across restarts and disk-log hydration so renderer `consumedCharOffset` deduplication never drops post-restart output.
5. **PTY lifecycle guards**: Async PTY callbacks (`onData`, quiet timers, `onExit`) must verify `isCurrentLiveNode(this.liveNodes, liveNode)` (i.e. `liveNodes.get(nodeId) === liveNode`) before mutating state.
6. **Snapshot hydration**: Renderer state reconciliation tracks per-collection revisions; high-frequency `terminal` events never invalidate metadata snapshots.

## Code Standards

Keep the same behavior with simple code, clear names, and explicit boundaries. Full rules, coupling metrics, and the naming unification table live in `docs/engineering-standards.md`. UI component rules live in `src/ui/AGENTS.md`.

- **Formatting & control flow**: Biome enforces 2-space indent, single quotes, LF, no extra semicolons, and sorted imports (`pnpm format`). Zero unused imports/variables, `const` by default, `===`, no `any`, no parameter reassignment. Prefer early `return`; never put `else` after `return`/`throw`; avoid nested ternaries and non-null `!` in `src/**` (allowed in `tests/**`).
- **Naming**:
  - Internal TS: `camelCase` variables/functions, `PascalCase` types/components, `SCREAMING_SNAKE_CASE` constants. Booleans use `is`/`has`/`can`/`should`; handlers use `handle<Verb>`, callback props `on<Verb>`; input DTOs use `*Input`.
  - Wire/DB boundary: `src/shared/types.ts` DTO fields stay `snake_case` to match SQLite columns and IPC/HTTP JSON directly — do not add a key-conversion layer.
  - One concept, one name: `handoff`, `*CharOffset` for terminal cursors, `permissionMode` vs. `decPrivateMode`, `message` (parent) vs. `userReport` (`--user` card). Avoid bare `entry`, `state`, `mode`, `status` when the domain noun is known.
- **File & function size**: New files ≤400 lines; >500 lines is a warning; >800 lines is on the split backlog with a ratchet ceiling (existing oversized files may not grow >25 lines beyond baseline). Target functions ≤60 lines and cognitive complexity ≤25 (Biome warns >80 lines / >50 complexity). Split by single responsibility and process boundary.
- **Coupling & cohesion**: Zero runtime import cycles. Dependencies point toward stability (`shared` has zero cross-area/runtime deps; `renderer` reaches the Kernel and Tauri host via `src/renderer/src/bridge/`, accesses capabilities only via `src/renderer/src/api.ts`, and uses UI primitives via `@/ui`). `node scripts/check-code-standards.mjs` enforces boundaries, cycles, and size budgets and reports per-module `Ca`/`Ce`/instability.
- **Packaging & dependencies**: Tauri stages `kernel`, `studio`, and runtime deps as loose files under `runtime/` so Node 24 runs them directly. Renderer packages go in `devDependencies`; keep `dependencies` limited to `@lydell/node-pty`, `@xterm/headless`, `@xterm/addon-serialize`, and `ws` — keep `ws` external so bundling does not stub its optional `bufferutil` peer. See §2.4 in `docs/engineering-standards.md`.

## Verification

Run before handing off changes:

```bash
pnpm check
pnpm check:standards
pnpm typecheck
pnpm test
pnpm build
pnpm audit:boundaries
```

- `pnpm test:ci` runs all of `tests/unit/` plus the SQLite service/recovery suites (`tests/integration/service.test.ts`, `tests/integration/recovery-manager.test.ts`) on macOS and Windows in `.github/workflows/ci.yml`. Prefer deterministic fake-timer unit tests over wall-clock sleeps, and put new long-lived behavior contracts in `tests/unit/` so they run automatically. Keep volatile full-screen TUI heuristics and real-PTY E2E suites out of `test:ci`; run them via `pnpm test`.
- `pnpm audit:boundaries` verifies `out/main/kernel/index.js`, `out/main/cli/studio.js`, and `out/main/chunks/*.js` contain zero `electron` imports, and that `out/main/index.js` and `out/preload/` do not exist.
- Offline ASR accuracy is verified headlessly by `src-tauri/tests/voice_asr_accuracy/`, which injects WAV PCM straight into the shipped offline ASR engine (via the `VoiceEngine` interface) and `VoiceManager` (no audio input or output device is opened). It skips cleanly unless `AGENT_STUDIO_VOICE_MODEL_DIR` (flat offline ASR asset directory, matching `.voice-model/asr/` fetched by `node scripts/fetch-voice-model.mjs` and bundled under `runtime/voice/asr/`) and `AGENT_STUDIO_VOICE_FIXTURE_DIR` (git-ignored `.voice-fixtures/`, never committed) are set:
  ```bash
  AGENT_STUDIO_VOICE_MODEL_DIR="$PWD/.voice-model/asr" \
  AGENT_STUDIO_VOICE_FIXTURE_DIR="$PWD/.voice-fixtures" \
  cargo test --manifest-path src-tauri/Cargo.toml --test voice_asr_accuracy -- --nocapture
  ```
  **Acoustic playback testing (`say`, `afplay`, speakers, etc.) is forbidden** — always test recognition by injecting audio files into the engine.

Integration tests use real SQLite, real PTYs (`tests/fixtures/fake-cli.mjs`), and the real `studio` CLI—do not mock PTYs in end-to-end orchestration tests.
