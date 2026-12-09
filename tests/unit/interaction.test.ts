import { describe, expect, it } from 'vitest'
import { detectInteractivePrompt, encodeTerminalKey } from '../../src/kernel/input-writer.ts'
import { mergeEnvPath } from '../../src/kernel/paths.ts'
import { splitCommandLine } from '../../src/shared/presets.ts'

const screen = (lines: string[]) => lines.join('\r\n')

describe('detectInteractivePrompt', () => {
  it('detects trust dialogs (Claude numbered style and default-No arrow style)', () => {
    const claudeTrust = screen([
      'Do you trust the files in this folder?',
      '',
      '/Users/dev/project',
      '',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
      '',
      'Enter to confirm · Esc to exit',
    ])
    expect(detectInteractivePrompt(claudeTrust, { preRendered: true })).toMatchObject({
      kind: 'trust',
      label: '信任目录确认',
    })

    const defaultNoTrust = screen([
      'Do you trust the files in this folder?',
      '',
      'C:\\Users\\dev\\project',
      '',
      '❯ No, exit',
      '  Yes, I trust this folder',
      '',
      '↑↓ navigate · Enter select · Esc exit',
    ])
    const match = detectInteractivePrompt(defaultNoTrust, { preRendered: true })
    expect(match?.kind).toBe('trust')
    expect(match?.excerpt).toContain('No, exit')
  })

  it('detects model migration prompts', () => {
    const migration = screen([
      'Model migration available',
      'claude-sonnet-4 is retiring soon.',
      '❯ 1. Migrate to the new model',
      '  2. Keep current model',
      '↑↓ to navigate · Enter to select',
    ])
    expect(detectInteractivePrompt(migration, { preRendered: true })?.kind).toBe('migration')
  })

  it('detects login/authentication prompts inside dialogs', () => {
    const loginBox = screen([
      '╭────────────────────────────────────────╮',
      '│ Select login method:                   │',
      '│ ❯ 1. Log in with your account          │',
      '│   2. Paste your API key                │',
      '╰────────────────────────────────────────╯',
    ])
    expect(detectInteractivePrompt(loginBox, { preRendered: true })).toMatchObject({
      kind: 'login',
      label: '登录认证提示',
    })

    const standaloneLogin = screen([
      'Welcome back!',
      'Log in to continue',
      '❯ 1. Sign in with browser',
      '  2. Enter your API key',
    ])
    expect(detectInteractivePrompt(standaloneLogin, { preRendered: true })?.kind).toBe('login')
  })

  it('detects permission approval prompts (boxed dialogs and y/n confirmations)', () => {
    const permissionBox = screen([
      '╭────────────────────────────────────────────╮',
      '│ Bash command: pnpm test                    │',
      '│ Do you want to proceed?                    │',
      '│ ❯ 1. Yes                                   │',
      "│   2. Yes, and don't ask again              │",
      '│   3. No                                    │',
      '╰────────────────────────────────────────────╯',
      'Esc to cancel',
    ])
    expect(detectInteractivePrompt(permissionBox, { preRendered: true })).toMatchObject({
      kind: 'permission',
      label: '权限确认请求',
    })

    const yesNo = 'Allow command execution of rm -rf dist? [y/n]'
    expect(detectInteractivePrompt(yesNo, { preRendered: true })?.kind).toBe('permission')
  })

  it('detects clarification question prompts (strong cues, boxed headers, and non-privileged y/n)', () => {
    const strong = screen([
      'Question 1 of 2',
      'Which schema should we use?',
      '❯ Existing schema',
      '  New schema',
      'Enter to select · ↑/↓ to navigate',
    ])
    expect(detectInteractivePrompt(strong, { preRendered: true })?.kind).toBe('question')

    const boxedQuestion = screen([
      '╭──────────────────────────────╮',
      '│ ? Which region should we use?│',
      '│ ❯ us-east-1                  │',
      '│   eu-west-1                  │',
      '│   Type something.            │',
      '╰──────────────────────────────╯',
    ])
    expect(detectInteractivePrompt(boxedQuestion, { preRendered: true })).toMatchObject({
      kind: 'question',
      label: '等待回答问题',
    })

    const fakeCliQuestion = screen([
      '? Clarification needed for worker: Which approach should we use?',
      '❯ Option A (default)',
      '  Option B (recommended)',
      '  Other (custom answer)',
      '↑↓ navigate · Enter select · or type an answer and press Enter',
      'Answer: ',
    ])
    expect(detectInteractivePrompt(fakeCliQuestion, { preRendered: true })?.kind).toBe('question')

    const yesNo = 'Use TypeScript for this module? (y/n)'
    expect(detectInteractivePrompt(yesNo, { preRendered: true })?.kind).toBe('question')
  })

  it('detects generic interactive modals and picker menus', () => {
    const modal = screen([
      'A new version is available.',
      '❯ 1. Update now',
      '  2. Skip',
      '↑↓ to navigate · Enter to select',
    ])
    expect(detectInteractivePrompt(modal, { preRendered: true })).toMatchObject({
      kind: 'modal',
      label: '交互确认弹窗',
    })
  })

  it('returns null for idle Claude/Codex/Gemini/Kimi/AGY prompts and busy spinners', () => {
    const idleScreens = [
      screen([
        '✻ Worked for 4s',
        '────────────────────',
        '❯ ',
        '────────────────────',
        '  ? for shortcuts',
      ]),
      screen(['──────────────', '› ', '──────────────', '  gpt-5.3-codex · 92% context left']),
      screen(['╭──────────╮', '│ >        │', '╰──────────╯', 'Type your message']),
      screen(['✨ ❯ ', '────────────────────', '  shift+tab to cycle']),
      screen(['│ >        │', '@ : mention files']),
      'user@host ~/project $ ',
      'user@host project % ',
    ]
    for (const idle of idleScreens) {
      expect(detectInteractivePrompt(idle, { preRendered: true }), idle).toBeNull()
    }

    const busyScreens = [
      screen([
        '✶ Thinking… (2s · ↓ 120 tokens)',
        '────────────────────',
        '❯ ',
        '────────────────────',
        '  esc to interrupt',
      ]),
      screen(['⠋ Running tests…']),
      screen(['● Compiling... (4s)']),
    ]
    for (const busy of busyScreens) {
      expect(detectInteractivePrompt(busy, { preRendered: true }), busy).toBeNull()
    }
  })

  it('does not false-positive on prose mentioning "Log in", "?", or numbered lists above an idle prompt', () => {
    const proseScreens = [
      screen([
        'Next steps:',
        '1. Log in to your cloud console and create a project.',
        '2. How do I configure vitest? Check vitest.config.ts.',
        '',
        '❯ ',
      ]),
      screen([
        'You can Sign in with GitHub later if you want sync.',
        'Why does pnpm build fail? Because the lockfile is stale.',
        '──────────────',
        '› ',
        '──────────────',
        '  ctrl+p commands',
      ]),
      screen([
        '╭────────────────────────────────────╮',
        '│ > Log in to                        │',
        '╰────────────────────────────────────╯',
      ]),
      '',
    ]
    for (const prose of proseScreens) {
      expect(detectInteractivePrompt(prose, { preRendered: true }), prose).toBeNull()
    }
  })
})

describe('encodeTerminalKey', () => {
  it('encodes CSI cursor keys in normal mode and SS3 cursor keys in DECCKM application mode', () => {
    const expected: Array<[string, string, string]> = [
      ['up', '\u001b[A', '\u001bOA'],
      ['down', '\u001b[B', '\u001bOB'],
      ['right', '\u001b[C', '\u001bOC'],
      ['left', '\u001b[D', '\u001bOD'],
      ['home', '\u001b[H', '\u001bOH'],
      ['end', '\u001b[F', '\u001bOF'],
      ['ArrowDown', '\u001b[B', '\u001bOB'],
    ]
    for (const [key, csi, ss3] of expected) {
      expect(encodeTerminalKey(key, false)).toBe(csi)
      expect(encodeTerminalKey(key, true)).toBe(ss3)
    }
  })

  it('encodes Enter, Esc, Tab, Shift+Tab, Space, Backspace, Delete, paging and function keys', () => {
    const cases: Array<[string, string]> = [
      ['enter', '\r'],
      ['Return', '\r'],
      ['esc', '\u001b'],
      ['escape', '\u001b'],
      ['tab', '\t'],
      ['shift+tab', '\u001b[Z'],
      ['Shift + Tab', '\u001b[Z'],
      ['backtab', '\u001b[Z'],
      ['space', ' '],
      ['backspace', '\u007f'],
      ['delete', '\u001b[3~'],
      ['pageup', '\u001b[5~'],
      ['pagedown', '\u001b[6~'],
      ['f1', '\u001bOP'],
      ['f4', '\u001bOS'],
      ['f5', '\u001b[15~'],
      ['f12', '\u001b[24~'],
    ]
    for (const [key, encoded] of cases) {
      expect(encodeTerminalKey(key, false), key).toBe(encoded)
      expect(encodeTerminalKey(key, true), key).toBe(encoded)
    }
  })

  it('encodes Ctrl and Alt/Meta/Opt modifiers', () => {
    expect(encodeTerminalKey('ctrl+c', false)).toBe('\u0003')
    expect(encodeTerminalKey('Control+D', false)).toBe('\u0004')
    expect(encodeTerminalKey('ctrl+z', true)).toBe('\u001a')
    expect(encodeTerminalKey('ctrl+[', false)).toBe('\u001b')
    expect(encodeTerminalKey('ctrl+space', false)).toBe('\u0000')
    expect(encodeTerminalKey('ctrl+@', false)).toBe('\u0000')
    expect(encodeTerminalKey('alt+b', false)).toBe('\u001bb')
    expect(encodeTerminalKey('meta+x', true)).toBe('\u001bx')
    expect(encodeTerminalKey('opt+1', false)).toBe('\u001b1')
  })

  it('passes through single printable characters (including CJK) and raw control keys', () => {
    for (const ch of ['a', '1', 'y', '?', '中', '\r', '\n', '\t', '\u001b']) {
      expect(encodeTerminalKey(ch, false)).toBe(ch)
    }
  })

  it('rejects empty and unsupported key combinations', () => {
    for (const bad of ['', '   ', 'f13', 'ctrl+shift+a', 'alt+enter', 'ctrl+ab', 'super+x']) {
      expect(() => encodeTerminalKey(bad, false), bad).toThrow()
    }
  })
})

describe('splitCommandLine', () => {
  it('splits POSIX commands with quotes, escaped spaces, and empty arguments', () => {
    expect(splitCommandLine('claude --model "sonnet 4" --name \'my worker\'')).toEqual([
      'claude',
      '--model',
      'sonnet 4',
      '--name',
      'my worker',
    ])
    expect(splitCommandLine('env GREETING=hello\\ world sh -c \'echo "hi there"\'')).toEqual([
      'env',
      'GREETING=hello world',
      'sh',
      '-c',
      'echo "hi there"',
    ])
    expect(splitCommandLine('tool "" \'\'')).toEqual(['tool', '', ''])
    expect(splitCommandLine('')).toEqual([])
  })

  it('preserves unquoted Windows backslash paths', () => {
    expect(
      splitCommandLine('C:\\Users\\dev\\bin\\tool.cmd --config C:\\Users\\dev\\config.json -v')
    ).toEqual(['C:\\Users\\dev\\bin\\tool.cmd', '--config', 'C:\\Users\\dev\\config.json', '-v'])
    expect(splitCommandLine('C:\\tools\\')).toEqual(['C:\\tools\\'])
  })

  it('handles quoted Windows paths with spaces, trailing backslashes, and escaped quotes', () => {
    expect(
      splitCommandLine('"C:\\Program Files\\My CLI\\bin\\tool.exe" --out "D:\\My Builds\\\\"')
    ).toEqual(['C:\\Program Files\\My CLI\\bin\\tool.exe', '--out', 'D:\\My Builds\\'])
    expect(splitCommandLine('"C:\\Program Files\\Tool\\\\" --flag')).toEqual([
      'C:\\Program Files\\Tool\\',
      '--flag',
    ])
    expect(splitCommandLine('tool "say \\"hello\\""')).toEqual(['tool', 'say "hello"'])
  })

  it('preserves UNC and extended-length Windows paths', () => {
    expect(splitCommandLine('\\\\server\\share\\tool.exe \\\\wsl$\\Ubuntu\\home\\dev')).toEqual([
      '\\\\server\\share\\tool.exe',
      '\\\\wsl$\\Ubuntu\\home\\dev',
    ])
    expect(splitCommandLine('\\\\?\\C:\\long\\path\\tool.exe')).toEqual([
      '\\\\?\\C:\\long\\path\\tool.exe',
    ])
    expect(splitCommandLine('"\\\\\\\\server\\\\My Share\\\\tool.exe"')).toEqual([
      '\\\\server\\My Share\\tool.exe',
    ])
  })

  it('preserves leading UNC double-backslash inside double quotes (currently collapses to single)', () => {
    expect(splitCommandLine('"\\\\server\\My Share\\tool.exe"')).toEqual([
      '\\\\server\\My Share\\tool.exe',
    ])
  })
})

describe('mergeEnvPath', () => {
  it('prepends and deduplicates POSIX PATH entries without mutating the input env', () => {
    const original = { PATH: '/usr/bin:/opt/bin:/usr/bin', HOME: '/home/dev' }
    const merged = mergeEnvPath(original, ['/shim/bin', '/opt/bin'], 'linux')
    expect(merged.PATH).toBe('/shim/bin:/opt/bin:/usr/bin')
    expect(original.PATH).toBe('/usr/bin:/opt/bin:/usr/bin')
    expect(merged.HOME).toBe('/home/dev')
  })

  it('keeps POSIX paths case-sensitive and uses ":" delimiter', () => {
    const merged = mergeEnvPath({ PATH: '/usr/Bin:/usr/bin' }, ['/usr/bin'], 'darwin')
    expect(merged.PATH).toBe('/usr/bin:/usr/Bin')
  })

  it('reuses existing Windows Path casing, removes duplicate PATH keys, and deduplicates case-insensitively', () => {
    const env = {
      Path: 'C:\\Windows\\System32;C:\\Users\\Dev\\bin',
      PATH: 'C:\\DuplicateKey\\bin',
      USERPROFILE: 'C:\\Users\\Dev',
    }
    const merged = mergeEnvPath(
      env,
      ['C:\\Users\\Dev\\bin', 'C:\\users\\dev\\BIN', 'D:\\Studio\\bin'],
      'win32'
    )
    expect(merged.Path).toBe(
      'C:\\Users\\Dev\\bin;D:\\Studio\\bin;C:\\Windows\\System32;C:\\DuplicateKey\\bin'
    )
    expect('PATH' in merged).toBe(false)
    expect(merged.USERPROFILE).toBe('C:\\Users\\Dev')
  })

  it('creates PATH when missing on Windows and drops empty entries', () => {
    const merged = mergeEnvPath({ Path: ' ; ; ' }, [' C:\\Shim ', ''], 'win32')
    expect(merged.Path).toBe('C:\\Shim')
    const fresh = mergeEnvPath({}, ['C:\\Shim'], 'win32')
    expect(fresh.PATH).toBe('C:\\Shim')
  })
})
