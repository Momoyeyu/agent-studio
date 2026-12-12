# Engineering Standards

Principle: **大道至简** — fewer lines that do the same job, with clear names and explicit boundaries. Prefer deleting code and reusing helpers over adding abstractions; never trade readability for cleverness or micro-benchmarks.

## 1. Tooling & Commands

| Command | Purpose | Gate |
| --- | --- | --- |
| `pnpm check` | Biome format + lint + import sorting | **0 errors** required |
| `pnpm format` | Apply Biome formatting | Run before committing |
| `node scripts/check-code-standards.mjs` | Hygiene, file-size ratchet, dependency direction, cycles, Ca/Ce/I coupling | **Exit 0** required (<100ms, zero deps) |
| `node scripts/check-code-standards.mjs --metrics` | Also print top fan-in (Ca) / fan-out (Ce) modules | Informational |
| `node scripts/check-code-standards.mjs --json` | Machine-readable report | CI / agent tooling |
| `node scripts/check-code-standards.mjs --update-baseline` | Re-record oversized-file line ceilings | Only for intentional baseline updates |

Suggested `package.json` script: `"check:standards": "node scripts/check-code-standards.mjs"`.

## 2. Hard Rules (死规则)

### 2.1 Formatting & Control Flow

- **Indent & whitespace**: 2 spaces, LF line endings, single quotes, no semicolons (`asNeeded`), ES5 trailing commas, max line width 100. No tabs, no trailing whitespace; every file ends with a newline.
- **Imports**: sorted automatically (`organizeImports`). Zero unused imports or variables (`error`). Delete dead code instead of commenting it out or prefixing `_` to silence lint.
- **Variables & types**: `const` by default (`useConst`); `===` / `!==` (`== null` allowed for null+undefined checks); no `any` (`noExplicitAny`); no parameter reassignment (`noParameterAssign`); omit inferrable type annotations (`let x = 0`, not `let x: number = 0`). Prefer template literals over string concatenation.
- **Non-null assertions**: avoid `!` in `src/**` — narrow with `if (!x) return` or throw an explicit error. Permitted in `tests/**` for concise test fixtures.
- **`if` / `else`**:
  - `if` does **not** require an `else`. Prefer guard clauses / early `return`.
  - **Never** write `else` immediately after a branch that returns, throws, breaks, or continues (`noUselessElse`, `error`).
  - **No nested ternaries** in TS logic — use `if/else` or extract a small helper (`noNestedTernary`, `warn`). Single ternaries are fine; keep JSX conditional rendering shallow.

### 2.2 File Length & Splitting

| Metric | Threshold | Enforcement |
| --- | --- | --- |
| New source file | **≤ 400 lines** | `check-code-standards.mjs` **error** |
| Any source file | **> 500 lines** | Listed in size budget |
| Any source file | **> 800 lines** | Split backlog + **ratchet ceiling** |
| Existing file already > 400 lines | Growth **> +25 lines** over baseline | `check-code-standards.mjs` **error** |
| Function body | Target **≤ 60 lines**; warn **> 80** non-blank lines | Biome `noExcessiveLinesPerFunction` (`warn`) |
| Cognitive complexity | Target **≤ 25**; warn **> 50** | Biome `noExcessiveCognitiveComplexity` (`warn`) |

**How to split**: by **single responsibility** and **process boundary**, never by arbitrary line ranges. Shipped examples (v0.6.2):
- `src/kernel/pty-manager.ts` → a 616-line facade composing single-purpose collaborators: `pty-process.ts` (spawn/exit), `pty-output.ts` (offsets & disk-log hydration), `pty-input.ts` (input queuing), `pty-readiness.ts` (prompt/quiet detection), `pty-types.ts` (shared session types & guards), `session-binding.ts` / `session-arbitration.ts` (CLI session IDs), and `headless-screen.ts` / `headless-text.ts` (lazy xterm rendering).
- `src/kernel/server.ts` (315 lines) → HTTP/WebSocket transport and bearer auth, delegating the RPC method table to `control-rpc.ts` (397 lines).
- `src/main/` → `main-window.ts` (window, menu, navigation guards), `kernel-client.ts` (kernel child-process lifecycle & handshake), `node-runtime.ts` (Node 24 discovery), and `proxy-env.ts` (loopback proxy sanitization), leaving `index.ts` (86 lines) as pure app wiring.
- `src/shared/cli-flags.ts` ← CLI flag/model/mode/brand inference extracted from `node-config.ts` (119 lines), re-exported from `node-config.ts` so kernel and renderer callers stay unchanged.

Next split candidates:
- `src/kernel/db.ts` (1282 lines; row mapping already in `db-rows.ts`) → schema/migrations vs. typed repository queries by aggregate (`nodes`, `messages`, `tasks`).
- `src/kernel/session-capture.ts` (1688 lines), `service.ts` (1393 lines), `model-discovery.ts` (1362 lines), `input-writer.ts` (831 lines).
- `src/renderer/src/App.tsx` & `components/Dialogs.tsx` → feature hooks + one dialog/panel per file, composing `@/ui` primitives.

When you split a file, **lower or remove** its entry in `FILE_LINE_BASELINE` so the budget only ever shrinks.

### 2.3 High Cohesion & Low Coupling (量化标准)

`node scripts/check-code-standards.mjs` builds the internal import graph and computes per-module and per-area coupling:

- **Ca (afferent coupling)**: how many modules import this module. High Ca = wide blast radius; keep high-Ca modules small, stable, and dependency-free (e.g. `src/shared/types.ts`, Ca=73).
- **Ce (efferent coupling)**: how many modules this module imports. High Ce (>12) = orchestrator/god-module; split by feature.
- **Instability `I = Ce / (Ca + Ce)`**: `0` = maximally stable, `1` = maximally unstable. Dependencies must point **toward stability** (`shared` → `kernel`/`ui`/`preload` → `main`/`renderer`/`cli`).

Baseline snapshot (143 modules, v0.6.2 @ `0184ce9`, via `node scripts/check-code-standards.mjs --metrics`):

| Area | Modules | Ca | Ce | Avg I | Rule |
| --- | ---: | ---: | ---: | ---: | --- |
| `shared` | 14 | 130 | 12 | 0.18 | Pure TS/types. Zero `electron`, zero `node:*`, zero cross-area imports. |
| `kernel` | 29 | 87 | 131 | 0.57 | Plain Node 24. Never import `electron`, `main`, `preload`, `renderer`, `ui`, `cli`. |
| `cli` | 8 | 16 | 25 | 0.60 | Plain Node 24. Never import `electron` or `main`/`preload`/`renderer`/`ui` (may reuse pure Node helpers like `kernel/skill.ts`). |
| `preload` | 1 | 1 | 2 | 0.67 | Narrow CJS `contextBridge`; imports only `electron` and `shared`. |
| `ui` | 20 | 78 | 44 | 0.45 | Renderer-only React primitives (see `src/ui/AGENTS.md`). |
| `renderer` | 64 | 135 | 225 | 0.59 | Capabilities only via `src/renderer/src/api.ts`; UI primitives via `@/ui`. |
| `main` | 7 | 8 | 16 | 0.52 | Electron Main orchestration. Never import `kernel`, `preload`, `renderer`, `ui`, `cli`; talk to the kernel over loopback HTTP/WS. |

**Hard architectural invariants (errors)**:
1. **Zero runtime import cycles** (Biome `noImportCycles` + Tarjan SCC in `check-code-standards.mjs`).
2. **Process boundaries** match the table above and `tests/unit/process-boundaries.test.ts`.
3. **Single preload gateway**: `window.agentStudio` may only be referenced in `src/renderer/src/api.ts` (and ambient `.d.ts` types).

**Cohesion heuristic**: one file owns one concept or aggregate. If a module mixes unrelated concerns (e.g. PTY lifecycle + HTTP routing + SQLite), it has low cohesion — extract cohesive modules and unit-test the pure logic in `src/shared/` or plain Node helpers.

### 2.4 Packaging & Dependency Boundaries

`electron-builder` ships `dependencies` into `Resources/app/node_modules` (with `asar: false`). Every unused package there adds megabytes and thousands of loose files, slowing installs, startup, and Windows antivirus scans.

1. **Renderer packages belong in `devDependencies`**: Vite already bundles React, Radix, Tailwind, `lucide-react`, and `@xterm/xterm` into `out/renderer`. Keep `dependencies` limited to the 4 Node runtime packages: `@lydell/node-pty`, `@xterm/headless`, `@xterm/addon-serialize`, and `ws` (~0.64 MB / 38 files total in `Resources/app`).
2. **Keep `asar: false`**: `out/main/kernel/index.js` and `out/main/cli/studio.js` are executed directly by system Node 24, which cannot read inside `app.asar`. `electron-builder.yml` strips `*.map` and `node_modules/**/src/**` instead.
3. **Keep `ws` external (do not add it to `externalizeDepsPlugin({ exclude })`)**: when bundled, `electron-vite` replaces `ws`'s uninstalled optional peer `bufferutil` with `{}`, defeating `ws`'s `try/catch` fallback and crashing `bufferUtil.unmask` on WebSocket frames ≥ 32 bytes.
4. **Keep `@xterm/headless` and `@xterm/addon-serialize` external**: `headless-screen.ts` lazily `require()`s them on the first PTY start, avoiding eager parsing during kernel cold start.
5. **Never bundle `electron` into the kernel or CLI**: verify with `pnpm audit:boundaries` after changing `dependencies` or `electron.vite.config.ts`.

## 3. Naming Conventions

### 3.1 Universal Rules

| Construct | Convention | Example |
| --- | --- | --- |
| Variables, parameters, functions, object fields (internal) | `camelCase`, domain noun explicit | `nodeId`, `handoffNode`, `totalCharOffset` |
| Types, interfaces, classes, React components | `PascalCase` | `AgentNode`, `PtyManager`, `TerminalView` |
| Module-level constants, IPC channel constants | `SCREAMING_SNAKE_CASE` | `EXPECTED_SESSION_GRACE_MS`, `IPC.NODE_SWITCH` |
| Files | `kebab-case.ts` for modules; `PascalCase.tsx` for React components | `pty-manager.ts`, `TerminalView.tsx` |
| **Serialization wire only** (SQLite columns, DTO fields in `src/shared/types.ts`, IPC/HTTP/CLI JSON) | `snake_case` | `root_dir`, `session_id`, `end_offset` |

> **Wire boundary rule**: `src/shared/types.ts` DTOs intentionally mirror SQLite columns and IPC/HTTP JSON directly (`db.ts` performs no key conversion). Keep DTO fields `snake_case` on the wire, convert to descriptive `camelCase` locals when computing, and **do not** introduce a global key-mapping layer.

- **Booleans**: `is*` / `has*` / `can*` / `should*` (`isLive`, `hasCapturedSession`, `shouldNotifyParent`).
- **Functions**: verb + domain noun (`recruitNode`, `sendMessage`, `waitUntilReady`, `peekScreen`).
- **Collections**: plural nouns for arrays/sets (`nodes`, `pendingChunks`); `<noun>By<key>` for maps (`nodesById`, `charOffsetsByNodeId`). Avoid bare `data`, `item`, `entry`, `state`, `temp`, `flag`.
- **UI handlers vs. callback props**: `handle<Verb>` for component-local handlers (`handleResetLayout`); `on<Verb>` for callback props (`onSelect`, `onHandoffNode`). Subscriptions return an unsubscribe function.
- **Command input DTOs**: `*Input` (`RecruitInput`, `SendMessageInput`). Do not introduce `*Params` or `*Payload` for the same purpose. Reserve `args: string[]` for CLI argument vectors.

### 3.2 命名统一对照表 A — 同物异名 (One concept, multiple names)

| # | Canonical concept (Glossary) | Divergent names today | Unified internal name | Wire / CLI contract (keep compatible) |
| --- | --- | --- | --- | --- |
| 1 | **Handoff** (switch active terminal to another node) | `handoff` (UI), `switchNode` / `SwitchNodeInput` (`service.ts:866`, `preload/index.ts:67`), `onSwitchAgent` (`OrgTree.tsx:48`) | `handoffNode`, `HandoffNodeInput`, `onHandoffNode` | Keep `studio switch` alias + `IPC.NODE_SWITCH` channel string; never call it 切换/Handoff |
| 2 | **Cumulative terminal character cursor** | `entry.totalChars` (`pty-manager.ts:404`), `end_offset` / `total_chars` (wire), `endOffset` / `baseOffset` (`TerminalView.tsx:135-154`), `this.offsets` (`pty-manager.ts:466`) | `totalCharOffset` (emitted total), `consumedCharOffset` (renderer `baseOffset`), `charOffsetsByNodeId` | Keep `end_offset` / `total_chars` on wire |
| 3 | **CLI family** (claude, codex, gemini…) | `brand` (`types.ts:27,333`), `PUBLIC_CLI_CAPABILITIES` (`shared/presets.ts:7`), `base_preset_id` | `cliFamily` (internal), `CLI_CAPABILITIES_BY_FAMILY` | Keep `brand` / `base_preset_id` on wire |
| 4 | **Preset definition vs. preset capabilities** | Both called `preset` (`presetLaunchString(capabilities)` in `kernel/presets.ts:30`) | `preset: CommandPreset` vs. `capabilities: PresetCapabilities` | Never name a `PresetCapabilities` value `preset` |
| 5 | **Working directory vs. project root** | `root_dir` (`Project`), `cwd` (`AgentNode`), `workDir` (`session-capture.ts:490`) | `cwd` (node process working dir), `projectRootDir` (project root) | Keep `root_dir` / `cwd` on wire |
| 6 | **Live PTY session registry** | `private live = new Map<string, LiveNode>()` (`pty-manager.ts:465`) | `liveNodes: Map<string, LiveNodeSession>` | Internal only |
| 7 | **CLI session ID** | `node.session_id`, `entry.boundSessionId`, `expectedInitialSessionId` (`pty-manager.ts:243`) | `sessionId` (bound session), `expectedInitialSessionId` (pre-assigned `--session-id`) | Keep `session_id` on wire; do not invent `currentSessionId` / `capturedSessionId` |
| 8 | **Screen read** | `getRenderedScreen` (`pty-manager.ts:1079`), `peek` (`:1092`) | `peekScreen` (internal), `getRenderedScreen` (raw buffer render) | CLI stays `studio peek` |
| 9 | **Readiness waits** | `waitUntilReady` (`pty-manager.ts:2034`) vs. `waitForNodeReadyForContinue` (`:2424`) | `waitUntilReady` (initial launch) vs. `waitUntilReadyForRecovery` (continue/resume) | Internal only |
| 10 | **Parent report vs. user card** | `StudioMessage` (`kind='report'`), `UserReport`, bare `report` in locals | `message: StudioMessage` (node→parent), `userReport: UserReport` (`--user` card) | Never name a variable bare `report` when both are in scope |
| 11 | **Snapshots** | `StudioSnapshot` (`types.ts:176`) vs. `TerminalSnapshot` (`:193`), both shortened to `snapshot` | `studioSnapshot` vs. `terminalSnapshot` | Keep type names as-is |

### 3.3 命名统一对照表 B — 同名异物 (One name, multiple concepts)

| Ambiguous name | Distinct concepts | Required disambiguation |
| --- | --- | --- |
| `mode` | `PermissionMode` (`types.ts:92`, `Dialogs.tsx:484`) vs. terminal DEC private mode 47/1047/1049 (`TerminalView.tsx:442`) | `permissionMode` vs. `decPrivateMode` (keep wire `mode` on DTOs) |
| `status` | `NodeStatus`, `NodeHandoffStatus`, `RecoveryStatus`, `SkillStatus` | `nodeStatus`, `handoffStatus`, `recoveryStatus`, `skillStatus` |
| `theme` / "模式" | UI color theme (copy says "深色模式" in `App.tsx:1017`) | Code identifier is `theme` / `colorScheme`, never `mode` |
| `offset` / `base` | Terminal character cursor vs. string slice index | `*CharOffset` for terminal stream; `startIndex` / `endIndex` for string slices |
| `entry` | PTY `LiveNode` (`pty-manager.ts`), `RecoveryEntry` (`types.ts:221`), `fs.Dirent` | `liveNode` / `session`, `recoveryEntry`, `dirent` |
| `pending` | Unflushed terminal chunks (`TerminalView.tsx:463`) vs. `MessageDelivery='pending'` (`types.ts:106`) | `pendingChunks` vs. `deliveryStatus` |
| `name` | Node name, project name, task name, preset name | `nodeName`, `projectName`, `taskName`, `presetName` in shared scopes |
| `state` | React state, store state, `NodeHandoffState`, `NodeInteractionState` | `handoffState`, `interactionState`, `studioSnapshot` |

### 3.4 Phase-2 Rename Status

Safe internal-only renames (zero protocol/DB impact; verify with `pnpm typecheck && pnpm test:ci`):

- [x] `switchNode` / `SwitchNodeInput` / `SwitchNodeResult` → `handoffNode` / `HandoffNodeInput` / `HandoffNodeResult`; `validateSwitchRequest` → `validateHandoffRequest`; `switch-handoff.ts` → `handoff-form.ts` (`IPC.NODE_SWITCH`, RPC `node.switch`, and `studio switch` CLI alias unchanged).
- [x] `onSwitchAgent` → `onHandoffNode` in `OrgTree.tsx`.
- [x] `TerminalView` `baseOffset` → `consumedCharOffset`; `composing` → `isComposing`.
- [x] `PtyManager.live` → `liveNodes`; `PtyManager.offsets` → `charOffsetsByNodeId`; local `entry` → `liveNode`; `capturedSinceStart` → `hasCapturedSessionSinceStart`; `totalChars` → `totalCharOffset`; `waitForNodeReadyForContinue` → `waitUntilReadyForRecovery` (wire `total_chars` / `end_offset` unchanged).

**Do NOT rename without a wire/storage migration**: DTO fields in `src/shared/types.ts` (`root_dir`, `session_id`, `end_offset`, `base_preset_id`, `brand`, `escalated_to_user`), SQLite column names, IPC channel strings in `src/shared/ipc.ts`, HTTP routes, and CLI subcommands/flags in `src/cli/studio.ts`.

## 4. Lint Rule Reference (`biome.json`)

| Rule | `src/**` | `tests/**` | Rationale |
| --- | --- | --- | --- |
| `assist.actions.source.organizeImports` | on | on | Deterministic import order |
| `correctness.noUnusedImports` / `noUnusedVariables` | error | error / warn | Remove dead code |
| `style.useConst`, `noInferrableTypes`, `useTemplate` | error | error | Concise, idiomatic TS |
| `style.noUselessElse` | error | error | Early-return style, flatter nesting |
| `style.noNestedTernary` | warn | off | Readable branching without blocking JSX/tests |
| `style.noParameterAssign` | error | off | Prevent accidental mutation bugs |
| `style.noNonNullAssertion` | warn | off | Explicit narrowing in prod code; terse tests |
| `suspicious.noDoubleEquals`, `noExplicitAny` | error | error | Type-safe comparisons & signatures |
| `suspicious.noImportCycles` | error | error | Keep the module DAG acyclic |
| `complexity.noExcessiveCognitiveComplexity` (50) | warn | off | Flag refactor candidates |
| `complexity.noExcessiveLinesPerFunction` (80) | warn | off | Flag oversized functions for splitting |
