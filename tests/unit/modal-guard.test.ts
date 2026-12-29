import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { createEventBroadcaster } from '../../src/kernel/index.ts'
import { analyzeInputScreen } from '../../src/kernel/interaction-prompt.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { QUIET_SETTLE_MS } from '../../src/kernel/pty-types.ts'
import type { ControlServerHandle } from '../../src/kernel/server.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { StudioEvent } from '../../src/shared/types.ts'

const RULE = '─'.repeat(118)
const TOP_RULE = '▔'.repeat(118)
const DASH_RULE = '╌'.repeat(118)

// QA Repro A (Kimi 2.11.1 Bash permission prompt), machine-specific paths/models scrubbed.
const KIMI_PERMISSION_SCREEN = [
  ' │                                                                                                                    │',
  ' │  Directory: /workspace/demo                                                                                        │',
  ' │  Session:   session_00000000-0000-4000-8000-000000000001                                                           │',
  ' │  Model:     Demo Model                                                                                             │',
  ' │  Version:   2.11.1                                                                                                 │',
  ' │  MCP:       1 connected                                                                                            │',
  ' │                                                                                                                    │',
  ` ╰${'─'.repeat(116)}╯`,
  ' ',
  ' ✦ Alpha Fast will retire on 2027-01-12 at 20:00 (UTC+8)',
  '   Run /model to select another available model before then',
  ' ',
  '   No session yet — one will be created on your first message.',
  '   MCP server "demo-mcp" connected · 2 tools (stdio)',
  ' ',
  ' ❯ 请立即用 Bash 工具运行这条命令：echo fixture > /tmp/p0-fixture-ok.txt （只运行这一条命令）',
  ' ',
  '   Thought for 1s',
  '   └ The user wants me to run a specific Bash command and nothing else. `echo fixture > /tmp/p0-fixture-ok.txt`',
  ` ${RULE}`,
  '   ▶ Run this command?',
  ' ',
  '   cwd: /workspace/demo',
  '   $ echo fixture > /tmp/p0-fixture-ok.txt',
  ' ',
  '   ▶ 1. Approve once',
  '     2. Approve for this session',
  '     3. Reject',
  '     4. Reject with feedback',
  ' ',
  '   ↑/↓ select · 1/2/3/4 choose · ↵ confirm',
  ` ${RULE}`,
].join('\n')

// QA Repro B (Kimi /permissions "Select permission mode" menu).
const KIMI_PERMISSION_MODE_SCREEN = [
  ' ❯ /permissions',
  '   /check-kimi-code-docs /permission-mode',
  ' ',
  '   Thinking',
  '   └ The user activated the `check-kimi-code-docs` skill and typed:',
  ' ',
  '  ⠋ Working for 4s',
  ` ${RULE}`,
  '  Select permission mode',
  '  ↑↓ navigate · Enter select · Esc cancel',
  ' ',
  '     Always Ask ← current',
  '     Auto-read only; everything else needs your approval first.',
  '   ❯ Ask When Needed',
  '     Routine edits and commands run automatically; risky actions, questions, and plans still ask.',
  '     Never Ask',
  '     Everything runs and is decided automatically; only plans in Plan mode wait for your review.',
  ' ',
  ` ${RULE}`,
  ' Demo Model thinking: max  …/workspace/demo  v2.11.1',
  '                                                                                                 context: 2% (16.6k/1M)',
].join('\n')

// QA Extra (Kimi /model chooser with a live spinner above it and a scrollbar on the right).
const KIMI_SELECT_MODEL_SCREEN = [
  ' ❯ /model',
  ' ',
  ' ● 正在切换模型',
  ' ',
  '  ⠏ Working for 7s',
  ` ${RULE}`,
  '  Select a model  (type to search)',
  '  Tab toggle provider · ↑↓ navigate · Enter select · Alt+S session-only · Esc cancel',
  '  Note: Switching models invalidates the existing prompt cache. Use /new to avoid extra token costs.',
  ' ',
  '   All   Kimi Code   Demo Cloud ',
  ' ',
  '     Alpha Fast                                  Kimi Code                                                            ┃',
  '     Alpha Pro                                   Kimi Code                                                            ┃',
  '     Beta Code                                   Kimi Code                                                            ┃',
  '     Gamma Max                                   Demo Cloud                                                           │',
  '   ❯ Demo Model                                  Demo Cloud ← current                                                 │',
  ' ',
  '  Thinking  (←→ to switch)',
  '     Off      Low      High    [ Max ]',
  ' ',
  ' ',
  ` ${RULE}`,
  ' Demo Model thinking: max  …/workspace/demo  v2.11.1',
  '                                                                                                 context: 2% (16.6k/1M)',
].join('\n')

// Deliberately outside analyzeInputScreen's vocabulary (no permission/approve/reject words, header
// ends in "?" so it is not a local settings menu): only the fail-closed backstop can stop it.
const UNRECOGNIZED_CHOOSER_SCREEN = [
  ` ${RULE}`,
  '  Apply workspace changes?',
  '    ▶ 1. Proceed with update',
  '      2. Hold off',
  '  ↑/↓ select · ↵ confirm',
  ` ${RULE}`,
  '  status: ready',
].join('\n')

// Unnumbered `❯` options satisfy Claude's `prompt_ready` regex, so promptRegion is
// true and the old backstop returned null immediately despite the `esc to close` menu footer.
const CLAUDE_UNNUMBERED_CHOOSER_SCREEN = [
  '  Choose how to handle the merge conflict',
  '  ❯ Keep current branch',
  '    Merge incoming branch',
  '  space to toggle · esc to close',
].join('\n')

// Word-wrapped Ink picker footer: neither line matches PICKER_BLOCKER_RE on its own, and the
// unnumbered `❯` option cursor again fakes promptRegion.
const CLAUDE_WRAPPED_PICKER_CHOOSER_SCREEN = [
  '  Pick your preferred region',
  '  ❯ Staging east',
  '    Production west',
  '  Enter to',
  '  select · ↑/↓ to navigate',
].join('\n')

// Codex `›` option rows likewise match Codex's prompt_ready; `Press enter to` / `continue` wraps.
const CODEX_WRAPPED_FOOTER_CHOOSER_SCREEN = [
  '  Choose sandbox policy',
  '› Read only workspace',
  '  Full access with network',
  '  Press enter to',
  '  continue',
].join('\n')

// Same wrapped picker as emitted by an ANSI-styling TUI (dim footer split across the wrap, colored
// cursor); xterm strips SGR codes into viewport text.
const CLAUDE_ANSI_WRAPPED_CHOOSER_SCREEN = [
  '  \x1b[1mChoose cache policy\x1b[0m',
  '  \x1b[36m❯\x1b[0m Keep cached artifacts',
  '    Rebuild from scratch',
  '  \x1b[2mEnter to\x1b[0m',
  '  \x1b[2mselect · ↑/↓ to navigate\x1b[0m',
].join('\n')

// Unnumbered `▶` rows match neither prompt_ready nor NUMBERED_CURSOR_RE, so urgent sends reach the
// pre-paste backstop directly; only the word-wrapped footer identifies the chooser.
const KIMI_WRAPPED_CONFIRM_CHOOSER_SCREEN = [
  '  Apply workspace changes',
  '  ▶ Proceed with update',
  '    Hold off until later',
  '  Press Enter to',
  '  confirm',
].join('\n')

const KIMI_ANSI_WRAPPED_CANCEL_CHOOSER_SCREEN = [
  '  \x1b[1mApply workspace changes\x1b[0m',
  '  \x1b[33m▶\x1b[0m Proceed with update',
  '    Hold off until later',
  '  \x1b[2mEsc to\x1b[0m',
  '  \x1b[2mcancel\x1b[0m',
].join('\n')

// Visible unboxed `>` draft composer (Gemini/Qwen style) above its status bar: old menu/picker
// chrome from command results or a dismissed /config panel above it must not block sends.
const GEMINI_IDLE_SCREEN = [
  '╭──────────────────────────────────────╮',
  '│ >                                    │',
  '╰──────────────────────────────────────╯',
  '~/proj (main)  no sandbox  gemini-2.5-pro',
].join('\n')

const GEMINI_DRAFT_BELOW_COMMAND_OUTPUT_SCREEN = [
  '$ my-tool --help',
  '  Usage examples:',
  '  ❯ 1. interactive picker example',
  '  ↑/↓ to navigate · Enter to select',
  '  Esc to cancel',
  '✦ Ready.',
  '> refactor the parser',
  '~/proj (main)  no sandbox  gemini-2.5-pro',
].join('\n')

const GEMINI_DRAFT_BELOW_STALE_PANEL_SCREEN = [
  '▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔',
  '  Settings  Status   Config   Usage   Stats',
  ...Array.from({ length: 18 }, (_, i) => `  output row ${i}`),
  '> draft after /config',
  '~/proj (main)  gemini-2.5-pro',
].join('\n')

// QA contrast: Claude /model picker (already caught before this change; must stay caught).
const CLAUDE_MODEL_MENU_SCREEN = [
  ' ▐▛███▛█   Claude Code v2.1.358',
  '▝▜██████▀  Opus 5.6 · API Usage Billing',
  ' ▝▝   ▝▝   /workspace/demo',
  '',
  '❯ /model',
  '',
  RULE,
  '  Select model',
  '  Your pick is the default for new sessions. For other models, use --model.',
  '',
  '  ❯ 1. Default (recommended) ✔  Use the default model (currently Opus 5.6) · $4/$20 per Mtok',
  '    2. Opus                     Opus 5.6 · For complex work and everyday tasks · $4/$20 per Mtok',
  '    3. Sonnet                   Sonnet 5.6 · Most efficient for simpler tasks · $2/$10 per Mtok',
  '',
  '  ◐ Medium effort (default) ←/→ to adjust',
  '',
  '  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel',
].join('\n')

// Cross-CLI audit: Claude first-run theme picker (dashed preview rule ╌, unnumbered cursor rows).
const CLAUDE_ONBOARDING_THEME_SCREEN = [
  " Let's get started.",
  '',
  ' Choose the text style that looks best with your terminal',
  ' To change this later, run /theme',
  '',
  ' ❯ ✔ Auto (match terminal)',
  '     Dark mode',
  '     Light mode',
  '     Dark mode (colorblind-friendly)',
  '     Light mode (colorblind-friendly)',
  '',
  ` ${DASH_RULE}`,
  '  1  function greet() {',
  '  2 -  console.log("Hello, World!");',
  '  2 +  console.log("Hello, Claude!");',
  '  3  }',
  ` ${DASH_RULE}`,
  '  Syntax theme: Monokai Extended (ctrl+t to disable)',
].join('\n')

// Cross-CLI audit: Claude tabbed full-screen panels (/config, /permissions, /status).
const CLAUDE_CONFIG_PANEL_SCREEN = [
  '  ⎿  Kept model as Opus 5.5 (default)',
  TOP_RULE,
  '  Settings  Status   Config   Usage   Stats',
  '',
  '  ⌕ Search settings…',
  '',
  '  ❯ Auto-compact                                on',
  '    Auto-compact window                         auto (400k tokens) ›',
  '    Idle compaction                             on',
  '    Default permission mode                     Auto (default)',
  '    Verbose output                              off',
  '    ↓ 21 more',
  '',
  '  ↓ to navigate · ↑ to switch tabs · esc to go back',
].join('\n')

const CLAUDE_PERMISSIONS_PANEL_SCREEN = [
  ' ▐▛███▛█   Claude Code v2.1.346',
  '▝▜██████▀  Opus 5.5 · API Usage Billing',
  ' ▝▝   ▝▝   /workspace/demo',
  '',
  '❯ /model',
  '  ⎿  Kept model as Opus 5.5 (default)',
  '',
  TOP_RULE,
  '  Permissions  Recently blocked   Allow   Ask   Deny   Auto mode   Workspace',
  '',
  "  Claude Code won't ask for these. Rules off in auto mode aren't listed.",
  '',
  '  ⌕ type to search',
  '',
  '  ❯ Add a new rule…',
  '',
  '  ↓ to navigate · ←/→ to switch · / to search · esc to close',
].join('\n')

const CLAUDE_STATUS_PANEL_SCREEN = [
  '  ⎿  Kept model as Opus 5.5 (default)',
  TOP_RULE,
  '  Settings  Status   Config   Usage   Stats',
  '',
  '  Version:                    2.1.346',
  '  Session name:               /rename to add a name',
  '  Session ID:                 00000000-0000-4000-8000-000000000002',
  '  Session kind:               interactive',
  '  cwd:                        /workspace/demo',
  '  Model:                      Default (claude-opus-5-5)',
].join('\n')

// Cross-CLI audit: Claude first-run security notes gate ("Press Enter to continue", no options).
const CLAUDE_SECURITY_NOTES_SCREEN = [
  'Welcome to Claude Code v2.1.346',
  '',
  ' Security notes:',
  '',
  ' 1. Claude can make mistakes.',
  "    You're responsible for Claude's actions and should always",
  '    review them, especially when running code.',
  '',
  ' 2. Due to prompt injection risks, only use it with code you trust',
  '',
  ' Press Enter to continue',
].join('\n')

// Cross-CLI audit: Codex login chooser ("> 1." cursor + "Press enter to continue").
const CODEX_LOGIN_SCREEN = [
  "  Welcome to Codex, OpenAI's command-line coding agent",
  ' ',
  '  Choose how you want to use Codex.',
  ' ',
  '> 1. Sign in with ChatGPT',
  '     Usage included with Plus, Pro, Business, and Enterprise plans',
  ' ',
  '  2. Sign in with Device Code',
  '     Sign in from another device with a one-time code',
  ' ',
  '  Press enter to continue',
].join('\n')

// Cross-CLI audit: Claude real Bash permission prompt. The REPL banner's "API Usage Billing" hits
// LOGIN_BLOCKER_RE (prio 4 > permission prio 3), so a nearer permission prompt must still win.
const CLAUDE_BASH_PERMISSION_SCREEN = [
  '',
  ' ▐▛███▛█   Claude Code v2.1.346',
  '▝▜██████▀  Opus 5.5 · API Usage Billing',
  ' ▝▝   ▝▝   /workspace/demo',
  '',
  '',
  '❯ create-marker',
  '',
  '⏺ Creating marker file',
  '  ⎿  $ touch /tmp/demo-cwd/should-not-exist.txt',
  '',
  RULE,
  ' Bash command',
  ' Create marker file',
  '',
  DASH_RULE,
  ' touch /tmp/demo-cwd/should-not-exist.txt',
  DASH_RULE,
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and always allow access to /tmp/demo-cwd from this project',
  '   3. Yes, and switch to auto mode · auto mode handles these prompts for you',
  '   4. No',
  '',
  ' tab to amend · esc to cancel',
].join('\n')

// Cross-CLI audit: Codex /permissions picker. The "› 1." cursor also satisfies Codex's
// prompt_ready regex, so classification must beat promptRegion.
const CODEX_PERMISSIONS_SCREEN = [
  ' ',
  '  >_ OpenAI Codex (v0.179.0)',
  '     /workspace/demo',
  ' ',
  '  Update Model Permissions',
  ' ',
  ' ',
  '› 1. Ask for approval  Read and edit workspace files and run commands, with approval required for internet access or',
  '                       edits outside the workspace',
  '  2. Approve for me    Only ask for actions detected as potentially unsafe',
  '  3. Full Access       Use with caution: Codex can edit files outside this workspace and access the internet without',
  '                       approval',
  '  4. Read Only         Read workspace files, with approval required for edits or internet access',
  ' ',
  '  enter select · esc back',
].join('\n')

// Cross-CLI audit: Codex /experimental toggle list (same "›" prompt_ready collision as /permissions).
const CODEX_EXPERIMENTAL_SCREEN = [
  ' ',
  '  >_ OpenAI Codex (v0.179.0)',
  '     /workspace/demo',
  ' ',
  '  Experimental features',
  '  Checked features are configured on. Some experimental features take effect only in new tasks or after restarting the',
  '  Codex server.',
  ' ',
  ' ',
  '› [ ] Analytics plan history         Preview five-hour and weekly allowance history for consumer accounts in /analytics.',
  '  [ ] Bundled tools in login shells  Keep bundled tools such as ripgrep available when login shell startup resets PATH.',
  '  [ ] Network proxy                  Apply network proxy restrictions to sandboxed sessions that already have network',
  '                                     access.',
  '  [ ] System proxy                   Use macOS or Windows system proxy settings for Codex requests.',
  '  [ ] Prevent sleep while running    Keep your computer awake while Codex is running a thread.',
  ' ',
  ' ',
  '  space toggle · enter save · esc cancel',
].join('\n')

// Cross-CLI audit: Claude OAuth code prompt (OAuth URL challenge redacted).
const CLAUDE_OAUTH_CODE_SCREEN = [
  'Welcome to Claude Code v2.1.346',
  '..........................................................',
  '',
  " Browser didn't open? Use the URL below to sign in (c to copy)",
  '',
  'https://claude.ai/oauth/authorize?code_challenge=REDACTED',
  '',
  " Hold Shift (Option in iTerm2, Fn in Terminal.app) while selecting to use your terminal's native copy",
  '',
  ' Paste code here if prompted',
  ' >  ',
  '',
  ' esc to go back',
].join('\n')

// Cross-CLI audit: agy `login --no-browser` authorization-code prompt (OAuth URL redacted).
const AGY_AUTH_CODE_SCREEN = [
  'Open this URL in a browser to sign in with Google:',
  '',
  '  https://accounts.google.com/o/oauth2/auth?client_id=REDACTED&code_challenge=REDACTED',
  '&redirect_uri=REDACTED&response_type=code',
  '',
  'Paste the authorization code (or full callback URL) and press Enter:',
].join('\n')

const CODEX_IDLE_SCREEN = [
  ' ',
  '  >_ OpenAI Codex (v0.179.0)',
  '     /workspace/demo',
  ' ',
  '  To get started, describe a task or try one of these commands:',
  ' ',
  '  /init - create an AGENTS.md file with instructions for Codex',
  '  /status - show current session configuration',
  '  /permissions - choose what Codex is allowed to do',
  '  /model - choose what model and reasoning effort to use',
  '  /review - review any changes and find issues',
  ' ',
  RULE,
  '› Ask Codex to do anything',
  RULE,
  '  gpt-5 default · /workspace/demo',
  '  ← for agents · ? for shortcuts                                                              ⚠ 2 warnings · f2 to view',
].join('\n')

const KIMI_IDLE_SCREEN = [
  ` ${RULE}`,
  ' ❯ ',
  ` ${RULE}`,
  ' Demo Model thinking: max  …/workspace/demo  v2.11.1',
  '                                                                                                 context: 2% (16.6k/1M)',
].join('\n')

const KIMI_BUSY_TOOL_SCREEN = [
  ' ▶ Running echo hello',
  '   hello',
  ' ⠋ Working for 3s',
  ` ${RULE}`,
  ' ❯ ',
  ` ${RULE}`,
  ' Demo Model thinking: max  …/workspace/demo  v2.11.1',
].join('\n')

// QA negative: Claude idle composer with "Not logged in" status bar.
const CLAUDE_NOT_LOGGED_IN_IDLE_SCREEN = [
  ' ▐▛███▛█   Claude Code v2.1.358',
  '▝▜██████▀  Opus 5.6 · API Usage Billing',
  ' ▝▝   ▝▝   /workspace/demo',
  '',
  RULE,
  '❯ ',
  RULE,
  '  ⏵⏵ auto mode on (shift+tab to cycle)                                                      Not logged in · run /login',
].join('\n')

// QA negative: Claude after a message with "Not logged in · Please run /login" and placeholder.
const CLAUDE_NOT_LOGGED_IN_AFTER_SEND_SCREEN = [
  ' ▐▛███▛█   Claude Code v2.1.358',
  '▝▜██████▀  Opus 5.6 · API Usage Billing',
  ' ▝▝   ▝▝   /workspace/demo',
  '',
  '❯ fixture-auth-check-ping',
  '  ⎿  Not logged in · Please run /login',
  '',
  RULE,
  '❯ Once fixed, send a message',
  RULE,
  '  ⏵⏵ auto mode on (shift+tab to cycle)                                                      Not logged in · run /login',
].join('\n')

const CLAUDE_BUSY_TOOL_SCREEN = [
  '⏺ Running command',
  '  ⎿  $ echo hi',
  '✶ Thinking… (4s)',
  RULE,
  '❯ ',
  RULE,
  '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt',
].join('\n')

const CLAUDE_PROSE_WITH_LIST_SCREEN = [
  '⏺ Would you like me to proceed with these steps?',
  '  1. Update the config file',
  '  2. Run the test suite',
  '  Let me know which option you prefer?',
  '',
  RULE,
  '❯ ',
  RULE,
  '  ? for shortcuts',
].join('\n')

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

// Same-cwd startup locks (Kimi does not pin --session-id) and paste verification poll on timers,
// so advance fake time until the promise settles instead of guessing a fixed delay.
const settleWithTimers = async <T>(pending: Promise<T>): Promise<T> => {
  let settled = false
  const markSettled = () => {
    settled = true
  }
  void pending.then(markSettled, markSettled)
  for (let elapsed = 0; elapsed < 15_000 && !settled; elapsed += 200) {
    await vi.advanceTimersByTimeAsync(200)
  }
  return pending
}

const createHarness = async (presetId: 'claude' | 'kimi' | 'codex' | 'gemini') => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-modal-guard-'))
  dirs.push(rootDir)
  vi.stubEnv('HOME', rootDir)
  vi.stubEnv('USERPROFILE', rootDir)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(rootDir, 'claude'))
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const bus = createEventBroadcaster(
    db,
    () => {},
    () => []
  )
  const pty = new PtyManager(
    db,
    { onTerminal: () => {}, onNodesChanged: bus.events.nodes },
    () => ({})
  )
  bus.bind(
    {
      broadcast: (_event: StudioEvent) => {},
      hasClients: () => true,
    } as unknown as ControlServerHandle,
    pty
  )
  managers.push(pty)
  const service = new StudioService(db, pty, bus.events)
  const written: string[] = []
  let emitData: (data: string) => void = () => {}
  vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async () => {
    const proc = {
      pid: process.pid,
      cols: 120,
      rows: 36,
      resize: vi.fn(),
      write: vi.fn((data: string) => {
        written.push(data)
      }),
      kill: vi.fn(),
      onData: vi.fn((cb: (data: string) => void) => {
        emitData = cb
        return { dispose: () => {} }
      }),
      onExit: vi.fn(() => ({ dispose: () => {} })),
    }
    return proc as unknown as IPty
  })

  const project = service.createProject({ name: 'modal', root_dir: rootDir })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'modal-guard',
    preset_id: presetId,
  })
  const worker = await service.recruit(
    { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: presetId, start: false },
    root.id
  )
  written.length = 0
  await settleWithTimers(pty.start(worker.id))
  pty.resize(worker.id, 120, 36)
  const idleScreen = {
    claude: CLAUDE_NOT_LOGGED_IN_IDLE_SCREEN,
    kimi: KIMI_IDLE_SCREEN,
    codex: CODEX_IDLE_SCREEN,
    gemini: GEMINI_IDLE_SCREEN,
  }[presetId]
  const renderScreen = async (screen: string) => {
    emitData(`\x1b[2J\x1b[H\x1b[?2004h${screen.replace(/\n/g, '\r\n')}`)
    await vi.advanceTimersByTimeAsync(40)
  }
  await renderScreen(idleScreen)
  await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
  expect(pty.liveNodes.get(worker.id)?.status).toBe('idle')
  written.length = 0

  const sendChat = (body: string) =>
    settleWithTimers(
      service.send({
        task_id: task.id,
        from_node_id: null,
        kind: 'user',
        targets: [worker.id],
        body,
      })
    )
  const sendUrgentChat = (body: string) =>
    settleWithTimers(
      service.send({
        task_id: task.id,
        from_node_id: null,
        kind: 'user',
        targets: [worker.id],
        body,
        interrupt: true,
      })
    )
  return { pty, service, task, worker, written, renderScreen, sendChat, sendUrgentChat }
}

describe('modal detection across built-in CLIs', () => {
  const analyze = (brand: 'claude' | 'kimi' | 'codex' | 'agy' | 'gemini', screen: string) =>
    analyzeInputScreen(screen, PUBLIC_CLI_CAPABILITIES[brand] ?? null, true)

  it.each([
    ['Kimi permission prompt', 'kimi' as const, KIMI_PERMISSION_SCREEN, 'permission'],
    [
      'Claude Bash permission (beats API Usage Billing banner)',
      'claude' as const,
      CLAUDE_BASH_PERMISSION_SCREEN,
      'permission',
    ],
    ['Codex /permissions picker', 'codex' as const, CODEX_PERMISSIONS_SCREEN, 'modal'],
    ['Codex login chooser', 'codex' as const, CODEX_LOGIN_SCREEN, 'login'],
  ])('classifies %s as an interactive prompt', (_name, brand, screen, kind) => {
    const result = analyze(brand, screen)
    expect(result.prompt?.kind).toBe(kind)
    expect(result.ready).toBe(false)
  })

  it.each([
    ['Kimi permission-mode menu', 'kimi' as const, KIMI_PERMISSION_MODE_SCREEN],
    ['Kimi /model chooser with spinner', 'kimi' as const, KIMI_SELECT_MODEL_SCREEN],
    ['Claude /model picker', 'claude' as const, CLAUDE_MODEL_MENU_SCREEN],
    ['Claude onboarding theme picker', 'claude' as const, CLAUDE_ONBOARDING_THEME_SCREEN],
    ['Claude /config panel', 'claude' as const, CLAUDE_CONFIG_PANEL_SCREEN],
    ['Claude /permissions panel', 'claude' as const, CLAUDE_PERMISSIONS_PANEL_SCREEN],
    ['Codex /experimental toggle list', 'codex' as const, CODEX_EXPERIMENTAL_SCREEN],
  ])('classifies %s as a local menu', (_name, brand, screen) => {
    const result = analyze(brand, screen)
    expect(result.localMenu).toBe(true)
    expect(result.ready).toBe(false)
  })

  it.each([
    ['unrecognized chooser', 'kimi' as const, UNRECOGNIZED_CHOOSER_SCREEN],
    ['Claude /status panel', 'claude' as const, CLAUDE_STATUS_PANEL_SCREEN],
    ['Claude security notes gate', 'claude' as const, CLAUDE_SECURITY_NOTES_SCREEN],
    ['Claude OAuth code prompt', 'claude' as const, CLAUDE_OAUTH_CODE_SCREEN],
    ['agy authorization-code prompt', 'agy' as const, AGY_AUTH_CODE_SCREEN],
    [
      'Claude unnumbered chooser (option cursor fakes promptRegion)',
      'claude' as const,
      CLAUDE_UNNUMBERED_CHOOSER_SCREEN,
    ],
    [
      'Claude wrapped picker footer chooser',
      'claude' as const,
      CLAUDE_WRAPPED_PICKER_CHOOSER_SCREEN,
    ],
    [
      'Codex wrapped footer chooser (› options match prompt_ready)',
      'codex' as const,
      CODEX_WRAPPED_FOOTER_CHOOSER_SCREEN,
    ],
    ['Kimi wrapped confirm chooser', 'kimi' as const, KIMI_WRAPPED_CONFIRM_CHOOSER_SCREEN],
  ])('fails closed via the backstop on %s that analyzeInputScreen misses', (_name, brand, screen) => {
    const result = analyze(brand, screen)
    expect(result.prompt).toBeNull()
    expect(result.localMenu).toBe(false)
    expect(result.ready).toBe(false)
    expect(result.modalBlocker).toBe('交互确认弹窗')
  })

  it.each([
    ['Kimi idle composer', 'kimi' as const, KIMI_IDLE_SCREEN],
    ['Claude idle (not logged in)', 'claude' as const, CLAUDE_NOT_LOGGED_IN_IDLE_SCREEN],
    ['Claude after not-logged-in reply', 'claude' as const, CLAUDE_NOT_LOGGED_IN_AFTER_SEND_SCREEN],
    ['Codex idle composer', 'codex' as const, CODEX_IDLE_SCREEN],
  ])('keeps %s ready and unblocked', (_name, brand, screen) => {
    const result = analyze(brand, screen)
    expect(result).toMatchObject({ prompt: null, localMenu: false, ready: true })
    expect(result.modalBlocker).toBeNull()
  })

  it.each([
    ['Kimi busy with ▶ Running tool lines', 'kimi' as const, KIMI_BUSY_TOOL_SCREEN],
    ['Claude busy with composer', 'claude' as const, CLAUDE_BUSY_TOOL_SCREEN],
  ])('does not mistake %s for a modal', (_name, brand, screen) => {
    const result = analyze(brand, screen)
    expect(result.prompt).toBeNull()
    expect(result.localMenu).toBe(false)
    expect(result.modalBlocker).toBeNull()
  })

  it('does not mistake assistant prose with questions and numbered lists for a modal', () => {
    const result = analyze('claude', CLAUDE_PROSE_WITH_LIST_SCREEN)
    expect(result).toMatchObject({ prompt: null, localMenu: false, ready: true })
    expect(result.modalBlocker).toBeNull()
  })

  it.each([
    [
      'Gemini draft composer below command output with picker/cancel chrome',
      'gemini' as const,
      GEMINI_DRAFT_BELOW_COMMAND_OUTPUT_SCREEN,
    ],
    [
      'Gemini draft composer below stale tabbed panel header',
      'gemini' as const,
      GEMINI_DRAFT_BELOW_STALE_PANEL_SCREEN,
    ],
  ])('does not mistake command results or stale chrome above a visible prompt for a modal: %s', (_name, brand, screen) => {
    const result = analyze(brand, screen)
    expect(result.prompt).toBeNull()
    expect(result.localMenu).toBe(false)
    expect(result.modalBlocker).toBeNull()
  })
})

describe('human direct Chat send modal guard', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(PtyProcessSupervisor.prototype, 'stop').mockResolvedValue()
    vi.spyOn(PtyProcessSupervisor.prototype, 'killOrphan').mockImplementation(async () => {})
  })

  afterEach(async () => {
    vi.useRealTimers()
    for (const pty of managers.splice(0)) await pty.stopAll()
    for (const db of dbs.splice(0)) db.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it.each([
    ['Kimi permission prompt (Repro A)', 'kimi' as const, KIMI_PERMISSION_SCREEN],
    ['Kimi permission-mode menu (Repro B)', 'kimi' as const, KIMI_PERMISSION_MODE_SCREEN],
    ['Kimi /model chooser', 'kimi' as const, KIMI_SELECT_MODEL_SCREEN],
    ['unrecognized chooser (backstop only)', 'kimi' as const, UNRECOGNIZED_CHOOSER_SCREEN],
    ['Claude Bash permission prompt', 'claude' as const, CLAUDE_BASH_PERMISSION_SCREEN],
    ['Claude /config panel', 'claude' as const, CLAUDE_CONFIG_PANEL_SCREEN],
    ['Claude /permissions panel', 'claude' as const, CLAUDE_PERMISSIONS_PANEL_SCREEN],
    ['Claude /status panel (backstop only)', 'claude' as const, CLAUDE_STATUS_PANEL_SCREEN],
    ['Claude security notes gate (backstop only)', 'claude' as const, CLAUDE_SECURITY_NOTES_SCREEN],
    ['Claude OAuth code prompt (backstop only)', 'claude' as const, CLAUDE_OAUTH_CODE_SCREEN],
    [
      'Codex /permissions picker (promptRegion collision)',
      'codex' as const,
      CODEX_PERMISSIONS_SCREEN,
    ],
    [
      'Codex /experimental list (promptRegion collision)',
      'codex' as const,
      CODEX_EXPERIMENTAL_SCREEN,
    ],
  ])('blocks a human Chat send on %s and writes zero bytes', async (_name, presetId, screen) => {
    const { pty, worker, written, renderScreen, sendChat } = await createHarness(presetId)
    await renderScreen(screen)
    if (
      screen === UNRECOGNIZED_CHOOSER_SCREEN ||
      screen === CLAUDE_STATUS_PANEL_SCREEN ||
      screen === CLAUDE_OAUTH_CODE_SCREEN
    ) {
      expect(pty.liveNodes.get(worker.id)?.writer.screenState().blocker).toBeNull()
    }

    const result = await sendChat('do not approve anything')

    expect(result[0]).toMatchObject({ delivery: 'failed', reason: 'interaction_blocked' })
    expect(written).toEqual([])
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
  })

  it.each([
    ['Kimi idle', 'kimi' as const, KIMI_IDLE_SCREEN],
    ['Kimi busy with composer', 'kimi' as const, KIMI_BUSY_TOOL_SCREEN],
    ['Claude idle (not logged in)', 'claude' as const, CLAUDE_NOT_LOGGED_IN_IDLE_SCREEN],
    ['Claude busy with composer', 'claude' as const, CLAUDE_BUSY_TOOL_SCREEN],
    ['Claude prose with list', 'claude' as const, CLAUDE_PROSE_WITH_LIST_SCREEN],
    ['Codex idle', 'codex' as const, CODEX_IDLE_SCREEN],
  ])('still delivers a human Chat send on %s', async (_name, presetId, screen) => {
    const { written, renderScreen, sendChat } = await createHarness(presetId)
    await renderScreen(screen)

    const result = await sendChat('hello agent')

    expect(result[0]).toMatchObject({ delivery: 'delivered' })
    expect(written).toEqual(['\x1b[200~hello agent\x1b[201~', '\r'])
  })

  it.each([
    ['Claude unnumbered chooser', 'claude' as const, CLAUDE_UNNUMBERED_CHOOSER_SCREEN],
    [
      'Claude wrapped picker footer chooser',
      'claude' as const,
      CLAUDE_WRAPPED_PICKER_CHOOSER_SCREEN,
    ],
    ['Codex wrapped footer chooser', 'codex' as const, CODEX_WRAPPED_FOOTER_CHOOSER_SCREEN],
    ['Claude ANSI wrapped picker chooser', 'claude' as const, CLAUDE_ANSI_WRAPPED_CHOOSER_SCREEN],
  ])('blocks a normal human Chat send with zero writes on %s', async (_name, presetId, screen) => {
    const { pty, worker, written, renderScreen, sendChat } = await createHarness(presetId)
    await renderScreen(screen)
    expect(pty.liveNodes.get(worker.id)?.writer.screenState().blocker).toBeNull()

    const result = await sendChat('must not approve or select')

    expect(result[0]).toMatchObject({ delivery: 'failed', reason: 'interaction_blocked' })
    expect(written).toEqual([])
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
  })

  it.each([
    ['Kimi wrapped Enter footer chooser', 'kimi' as const, KIMI_WRAPPED_CONFIRM_CHOOSER_SCREEN],
    [
      'Kimi ANSI wrapped Esc footer chooser',
      'kimi' as const,
      KIMI_ANSI_WRAPPED_CANCEL_CHOOSER_SCREEN,
    ],
  ])('blocks an urgent human Chat send with zero writes even on retries on %s', async (_name, presetId, screen) => {
    const { pty, worker, written, renderScreen, sendUrgentChat } = await createHarness(presetId)
    await renderScreen(screen)
    expect(pty.liveNodes.get(worker.id)?.writer.screenState().blocker).toBeNull()

    const result = await sendUrgentChat('urgent must not approve')
    expect(result[0]).toMatchObject({
      delivery: 'queued',
      reason: 'interaction_blocked',
      interrupt: 'queued',
    })
    await vi.advanceTimersByTimeAsync(12_000)
    expect(written).toEqual([])
  })

  it.each([
    'normal',
    'urgent',
  ])('protects a typed Gemini draft after stale picker output (%s)', async (mode) => {
    const { pty, worker, written, renderScreen, sendChat, sendUrgentChat } =
      await createHarness('gemini')
    pty.writeInput(worker.id, 'refactor the parser')
    await renderScreen(GEMINI_DRAFT_BELOW_COMMAND_OUTPUT_SCREEN)
    written.length = 0
    await (mode === 'urgent' ? sendUrgentChat : sendChat)('do not append to draft')
    expect(written).toEqual([])
  })
})
