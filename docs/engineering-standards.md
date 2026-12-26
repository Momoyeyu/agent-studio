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

Split by responsibility and runtime boundary. Keep public entry points stable. The kernel has these internal boundaries.

```mermaid
flowchart TD
  service[StudioService] --> recruitment[Recruitment and workspace validation]
  service --> messages[Message delivery and interrupts]
  service --> interactions[Interaction access and notes]
  service --> db[StudioDb]
  db --> recovery[Recovery settings and crash plan]
  db --> rows[Row decoding]
  service --> pty[PtyManager]
  pty --> input[Guarded terminal input]
  pty --> output[Output and snapshots]
  output --> logs[Ordered log writes per node]
```

When you split a file, **lower or remove** its entry in `FILE_LINE_BASELINE` so the budget only ever shrinks.

### 2.3 High Cohesion & Low Coupling (量化标准)

`node scripts/check-code-standards.mjs` builds the internal import graph and computes per-module and per-area coupling:

| Measure | Definition | Review guidance |
| --- | --- | --- |
| Ca | Modules importing this module | Keep widely used contracts small and stable. |
| Ce | Modules this module imports | Review modules with more than 12 dependencies for mixed responsibilities. |
| Instability | `Ce / (Ca + Ce)` | Dependencies should point toward stable modules. |

Run `node scripts/check-code-standards.mjs --metrics` for the current graph. Runtime cycles are forbidden. Follow the process boundaries in [AGENTS.md](../AGENTS.md). Renderer capabilities go through `api.ts` and `bridge/`. Only `bridge/tauri-host.ts` imports `@tauri-apps/api`.

**Cohesion heuristic**: one file owns one concept or aggregate. If a module mixes unrelated concerns (e.g. PTY lifecycle + HTTP routing + SQLite), it has low cohesion — extract cohesive modules and unit-test the pure logic in `src/shared/` or plain Node helpers.

### 2.4 Packaging & Dependency Boundaries

`scripts/stage-tauri-runtime.mjs` stages `dependencies` as loose files under `runtime/node_modules` for the Tauri desktop shell. Every unused package there adds megabytes and thousands of loose files, slowing installs, startup, and Windows antivirus scans.

1. **Renderer packages belong in `devDependencies`**: Vite already bundles React, Radix, Tailwind, `lucide-react`, and `@xterm/xterm` into `out/renderer`. Keep `dependencies` limited to the 4 Node runtime packages: `@lydell/node-pty`, `@xterm/headless`, `@xterm/addon-serialize`, and `ws`.
2. **Stage loose runtime files**: `out/main/kernel/index.js` and `out/main/cli/studio.js` run directly under Node 24 from `runtime/out/main/`. Staging strips `*.map` and `node_modules/**/src/**` and forbids `out/main/index.js` and `out/preload/`.
3. **Keep `ws` in `RUNTIME_EXTERNALS` in `vite.node.config.ts`**: bundlers can stub `ws`'s uninstalled optional peer `bufferutil` with `{}`, defeating `ws`'s `try/catch` fallback and crashing `bufferUtil.unmask` on WebSocket frames ≥ 32 bytes.
4. **Keep `@xterm/headless` and `@xterm/addon-serialize` external**: `headless-screen.ts` lazily `require()`s them on the first PTY start, avoiding eager parsing during kernel cold start.
5. **Never bundle `electron` into the kernel or CLI**: run `pnpm build && pnpm audit:boundaries` after changing `dependencies` or `vite.node.config.ts`.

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

### 3.2 Domain names and compatibility

| Domain | Internal distinction | Stable boundary |
| --- | --- | --- |
| Session changes | `handoffNode`, `HandoffNodeInput`, `onHandoffNode` | Preserve `studio switch`, `IPC.NODE_SWITCH` and the RPC alias `node.switch` for `node.handoff`. |
| Terminal cursors | `totalCharOffset`, `consumedCharOffset`, `queuedEndOffset` | Keep `end_offset` and `total_chars` in character units across log trimming and restarts. |
| CLI selection | `preset: CommandPreset`, `capabilities: PresetCapabilities`, `brand` | A stored `preset_id` is an identity. Only explicit user references can match a display name or command. |
| Process identity | `liveNodes`, `liveNode`, `incarnation` | Preserve `session_id` and distinguish it from the current process. |
| Directory | `projectRootDir`, `cwd` | Keep `root_dir`, `cwd` and task `storage_dir` distinct. |
| Terminal and launch | `permissionMode`, `decPrivateMode`, `theme` | Preserve `mode` on launch DTOs. |
| Screen reads | `getRenderedScreen`, `peek`, `waitUntilReadyForRecovery` | Preserve `studio peek`. |
| Reports | `message: StudioMessage`, `userReport: UserReport` | Parent messages and `--user` cards have distinct recipients. |
| Snapshots and status | `studioSnapshot`, `terminalSnapshot`, `nodeStatus`, `recoveryStatus` | Keep wire types and names stable. |

Changes to DTO fields, SQLite columns, IPC channels, HTTP routes and CLI flags require a compatibility plan.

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
