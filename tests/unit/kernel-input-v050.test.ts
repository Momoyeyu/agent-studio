import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Terminal } from '@xterm/headless'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  encodeTerminalKey,
  encodeTerminalKeySteps,
  NodeInputWriter,
  splitTerminalKeyChord,
  type WriterTarget,
} from '../../src/kernel/input-writer.ts'
import {
  buildNodeLaunch,
  inferPresetFromStartupCommand,
  resolveSessionCapturePreset,
} from '../../src/kernel/presets.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { detectManualSessionOverrides } from '../../src/shared/handoff-command.ts'
import {
  isCtrlEnterSeq,
  isCtrlNSeq,
  isCtrlSSeq,
  isCtrlXSeq,
  isKernelAnsweredTerminalReply,
} from '../../src/shared/terminal.ts'

const tempDirs: string[] = []
const openDbs: StudioDb[] = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const openDb = (path = ':memory:', options: { resetActiveStatuses?: boolean } = {}): StudioDb => {
  const db = new StudioDb(path, options)
  openDbs.push(db)
  return db
}

afterEach(() => {
  vi.useRealTimers()
  for (const db of openDbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed.
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('v0.5.0 terminal key encoding & chords', () => {
  it('encodes Kitty CSI-u modified keys including alternate shifted keys (flag 4)', () => {
    expect(encodeTerminalKey('ctrl+x', false, 1)).toBe('\x1b[120;5u')
    expect(encodeTerminalKey('ctrl+s', false, 1)).toBe('\x1b[115;5u')
    expect(encodeTerminalKey('ctrl+n', false, 1)).toBe('\x1b[110;5u')
    expect(encodeTerminalKey('ctrl+enter', false, 1)).toBe('\x1b[13;5u')
    expect(encodeTerminalKey('ctrl+-', false, 1)).toBe('\x1b[45;5u')
    expect(encodeTerminalKey('ctrl+shift+-', false, 5)).toBe('\x1b[45:95;6u')
    expect(encodeTerminalKey('ctrl+shift+b', false, 5)).toBe('\x1b[98:66;6u')
    expect(encodeTerminalKey('ctrl+shift+b', false, 1)).toBe('\x1b[98;6u')
    expect(encodeTerminalKey('ctrl++', false, 5)).toBe('\x1b[61;5u')
    expect(encodeTerminalKey('ctrl+shift++', false, 5)).toBe('\x1b[61:43;6u')
    expect(encodeTerminalKey('cmd+p', false, 1)).toBe('\x1b[112;9u')
    expect(encodeTerminalKey('cmd+k', false, 1)).toBe('\x1b[107;9u')
    expect(encodeTerminalKey('alt+enter', false, 1)).toBe('\x1b[13;3u')
    expect(encodeTerminalKey('enter', false, 8)).toBe('\x1b[13u')
    expect(encodeTerminalKey('enter', false, 1)).toBe('\r')
  })

  it('encodes legacy C0 / modifyOtherKeys / CSI modifiers when Kitty flags are 0', () => {
    expect(encodeTerminalKey('ctrl+x', false, 0)).toBe('\x18')
    expect(encodeTerminalKey('ctrl+s', false, 0)).toBe('\x13')
    expect(encodeTerminalKey('ctrl+-', false, 0)).toBe('\x1f')
    expect(encodeTerminalKey('ctrl+enter', false, 0)).toBe('\x1b[27;5;13~')
    expect(encodeTerminalKey('alt+enter', false, 0)).toBe('\x1b\r')
    expect(encodeTerminalKey('alt+backspace', false, 0)).toBe('\x1b\x7f')
    expect(encodeTerminalKey('ctrl+up', false, 0)).toBe('\x1b[1;5A')
    expect(encodeTerminalKey('Shift + Tab', false, 0)).toBe('\x1b[Z')
    expect(() => encodeTerminalKey('cmd+k', false, 0)).toThrow(/Unsupported key/)
  })

  it('splits chords such as "ctrl+x ctrl+s" into ordered steps', () => {
    expect(splitTerminalKeyChord('  ctrl+x   ctrl+s ')).toEqual(['ctrl+x', 'ctrl+s'])
    expect(encodeTerminalKeySteps(['ctrl+x ctrl+s'], false, 1)).toEqual([
      '\x1b[120;5u',
      '\x1b[115;5u',
    ])
    expect(encodeTerminalKeySteps(['ctrl+x ctrl+s'], false, 0)).toEqual(['\x18', '\x13'])
    expect(encodeTerminalKeySteps(['down', 'ctrl+x enter'], true, 0)).toEqual([
      '\x1bOB',
      '\x18',
      '\r',
    ])
  })

  it('recognizes Ctrl+X / Ctrl+S / Ctrl+N / Ctrl+Enter across C0 and Kitty CSI-u without matching releases', () => {
    expect(isCtrlXSeq('\x18')).toBe(true)
    expect(isCtrlXSeq('\x1b[120;5u')).toBe(true)
    expect(isCtrlXSeq('\x1b[120;5:3u')).toBe(false)
    expect(isCtrlSSeq('\x13')).toBe(true)
    expect(isCtrlSSeq('\x1b[115;5u')).toBe(true)
    expect(isCtrlNSeq('\x0e')).toBe(true)
    expect(isCtrlNSeq('\x1b[110;5u')).toBe(true)
    expect(isCtrlEnterSeq('\x1b[13;5u')).toBe(true)
    expect(isCtrlEnterSeq('\x1b[27;5;13~')).toBe(true)
    expect(isCtrlEnterSeq('\r')).toBe(false)
    expect(isCtrlEnterSeq('\x1b[13;2u')).toBe(false)
  })
})

describe('v0.5.0 @xterm/headless native terminal query negotiation', () => {
  const writeAndCollect = async (term: Terminal, chunk: string): Promise<string> => {
    const replies: string[] = []
    const disposable = term.onData((data) => replies.push(data))
    try {
      await new Promise<void>((resolve) => term.write(chunk, () => resolve()))
    } finally {
      disposable.dispose()
    }
    return replies.join('')
  }

  it('answers Kitty flags, XTVERSION, DA1, CPR and DECXCPR with kernel-owned replies', async () => {
    const term = new Terminal({
      cols: 80,
      rows: 24,
      allowProposedApi: true,
      vtExtensions: { kittyKeyboard: true },
    })
    try {
      const initialKitty = await writeAndCollect(term, '\x1b[?u')
      expect(initialKitty).toBe('\x1b[?0u')
      expect(isKernelAnsweredTerminalReply(initialKitty)).toBe(true)

      const pushed = await writeAndCollect(term, '\x1b[>5u\x1b[?u')
      expect(pushed).toBe('\x1b[?5u')
      const popped = await writeAndCollect(term, '\x1b[<u\x1b[?u')
      expect(popped).toBe('\x1b[?0u')

      for (const [query, label] of [
        ['\x1b[>0q', 'XTVERSION'],
        ['\x1b[c', 'DA1'],
        ['\x1b[>c', 'DA2'],
        ['\x1b[6n', 'CPR'],
        ['\x1b[?6n', 'DECXCPR'],
      ] as const) {
        const reply = await writeAndCollect(term, query)
        expect(reply.length, label).toBeGreaterThan(0)
        expect(isKernelAnsweredTerminalReply(reply), `${label}: ${JSON.stringify(reply)}`).toBe(
          true
        )
      }
    } finally {
      term.dispose()
    }
  })
})

describe('v0.5.0 NodeInputWriter protocol reply bypass', () => {
  it('writes terminal protocol replies immediately even while a prompt submission holds the user-input buffer', async () => {
    vi.useFakeTimers()
    const writes: string[] = []
    const target: WriterTarget = {
      isAlive: () => true,
      write: (data) => writes.push(data),
      getOutputLength: () => writes.join('').length,
      getOutputSince: (offset) => writes.join('').slice(offset),
      getTail: () => '',
    }
    const writer = new NodeInputWriter(target, null)

    const submitting = writer.submitPrompt('queued prompt')
    await vi.advanceTimersByTimeAsync(10)
    expect(writes).toEqual(['queued prompt'])

    writer.writeUserInput('\x1b[?5u\x1b[?1;2c')
    writer.writeUserInput('u')
    expect(writes).toEqual(['queued prompt', '\x1b[?5u\x1b[?1;2c'])

    await vi.advanceTimersByTimeAsync(200)
    await submitting
    expect(writes).toEqual(['queued prompt', '\x1b[?5u\x1b[?1;2c', '\r', 'u'])
  })
})

describe('v0.5.0 preset env-prefix parsing & manual session override warnings', () => {
  it('skips env -u / -i / --unset options so wrapper aliases and capture presets resolve correctly', () => {
    const db = openDb()
    const wrapper = db.upsertPreset({
      id: 'team-wrapper',
      base_preset_id: 'claude',
      display_name: 'Team Wrapper',
      command: '/opt/team/bin/claude-wrapper',
      args: ['--internal-flag'],
      env: { TEAM_MODE: '1' },
    })

    const cmd =
      'env -u CLAUDE_CODE_CHILD_SESSION --unset=CLAUDECODE -u TMUX HOME=/tmp/iso-home /opt/team/bin/claude-wrapper --internal-flag'
    const inferred = inferPresetFromStartupCommand(db.listPresets(), cmd)
    expect(inferred.preset?.id).toBe(wrapper.id)
    expect(inferred.brand).toBe('claude')
    expect(inferred.capabilities?.brand).toBe('claude')

    const capture = resolveSessionCapturePreset(
      db,
      { preset_id: 'custom', startup_command: cmd },
      'claude'
    )
    expect(capture?.command).toBe('/opt/team/bin/claude-wrapper')
    expect(capture?.env).toMatchObject({ TEAM_MODE: '1', HOME: '/tmp/iso-home' })
    expect(capture?.env).not.toHaveProperty('CLAUDE_CODE_CHILD_SESSION')

    const cleanEnv = resolveSessionCapturePreset(
      db,
      {
        preset_id: 'custom',
        startup_command: 'env -i FOO=1 -0 -u FOO BAR=2 claude --model opus',
      },
      'claude'
    )
    expect(cleanEnv?.command).toBe('claude')
    expect(cleanEnv?.env).toEqual({ BAR: '2' })

    const explicitBinary = resolveSessionCapturePreset(
      db,
      {
        preset_id: 'custom',
        startup_command: 'env -i FOO=1 -u FOO BAR=2 /usr/local/bin/my-claude --model opus',
      },
      'claude'
    )
    expect(explicitBinary?.command).toBe('/usr/local/bin/my-claude')
    expect(explicitBinary?.args).toEqual(['--model', 'opus'])
    expect(explicitBinary?.env).toEqual({ BAR: '2' })
  })

  it('detects manual session env vars and resume/persistence flags without false positives', () => {
    expect(
      detectManualSessionOverrides(
        'env CLAUDE_CODE_CHILD_SESSION=1 -u CLAUDE_CODE_SESSION_ID claude --session-id 11111111-1111-4111-8111-111111111111 --no-session-persistence'
      )
    ).toEqual(
      expect.arrayContaining([
        'CLAUDE_CODE_CHILD_SESSION',
        'CLAUDE_CODE_SESSION_ID',
        '--session-id',
        '--no-session-persistence',
      ])
    )
    expect(detectManualSessionOverrides('CLAUDECODE=1 claude --resume abc --fork-session')).toEqual(
      expect.arrayContaining(['CLAUDECODE', '--resume', '--fork-session'])
    )
    expect(detectManualSessionOverrides('claude --continue')).toEqual(['--continue'])

    expect(
      detectManualSessionOverrides('HOME=/tmp/custom CLAUDE_CONFIG_DIR=/cfg claude --model opus')
    ).toEqual([])
    expect(detectManualSessionOverrides('claude -p "explain --resume"')).toEqual([])
    expect(detectManualSessionOverrides('sh -c "claude --resume abc"')).toEqual(['--resume'])
    expect(detectManualSessionOverrides('')).toEqual([])
  })
})

describe('v0.5.0 all-node session guardian contracts', () => {
  const seedNodes = (db: StudioDb) => {
    const now = Date.now()
    const project = db.createProject({ name: 'guardian', root_dir: '/tmp/guardian' })
    const rootId = 'n-root'
    db.insertTaskWithRoot(
      {
        id: 'task-guardian',
        project_id: project.id,
        name: 'guardian-task',
        root_node_id: rootId,
        created_at: now,
        updated_at: now,
      },
      {
        id: rootId,
        task_id: 'task-guardian',
        parent_id: null,
        name: 'boss',
        role: 'leader',
        emoji: null,
        preset_id: 'claude',
        model: null,
        mode: 'default',
        startup_command: null,
        cwd: '/tmp/guardian',
        status: 'running',
        session_id: '11111111-1111-4111-8111-111111111111',
        sort_order: 0,
        unread_count: 0,
        last_active_at: now,
        exit_code: null,
        created_at: now,
        updated_at: now,
      },
      'root-token'
    )
    const mkWorker = (
      id: string,
      status: 'running' | 'idle' | 'stopped',
      sessionId: string,
      startupCommand: string | null = null
    ) =>
      db.createNode({
        id,
        task_id: 'task-guardian',
        parent_id: rootId,
        name: id,
        role: 'worker',
        emoji: null,
        preset_id: startupCommand ? 'custom' : 'claude',
        model: null,
        mode: 'default',
        startup_command: startupCommand,
        cwd: '/tmp/guardian',
        status,
        session_id: sessionId,
        last_active_at: now,
        exit_code: null,
      }).node

    return {
      running: mkWorker('n-running', 'running', '22222222-2222-4222-8222-222222222222'),
      idle: mkWorker('n-idle', 'idle', '33333333-3333-4333-8333-333333333333'),
      stopped: mkWorker('n-stopped', 'stopped', '44444444-4444-4444-8444-444444444444'),
      stoppedWrapper: mkWorker(
        'n-stopped-wrapper',
        'stopped',
        '55555555-5555-4555-8555-555555555555',
        'env -u CLAUDE_CODE_CHILD_SESSION HOME=/tmp/iso claude'
      ),
    }
  }

  it('keeps stopped nodes readable, untouched, and unspawned across reopen, snapshot, and hydration scans', async () => {
    const dir = makeTempDir('studio-guardian-')
    const dbPath = join(dir, 'studio.db')
    const db1 = openDb(dbPath)
    const seeded = seedNodes(db1)
    db1.close()

    const db2 = openDb(dbPath, { resetActiveStatuses: true })
    const spawned: string[] = []
    const pty = new PtyManager(db2, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
    const originalStart = pty.start.bind(pty)
    pty.start = async (nodeId: string) => {
      spawned.push(nodeId)
      await originalStart(nodeId)
    }

    const recoverySnapshot = pty.captureShutdownRecoverySnapshot()
    expect(recoverySnapshot).toEqual([])

    for (const id of [seeded.stopped.id, seeded.stoppedWrapper.id]) {
      const node = db2.getNode(id)
      expect(node?.status).toBe('stopped')
      expect(node?.session_id).toBe(
        id === seeded.stopped.id
          ? '44444444-4444-4444-8444-444444444444'
          : '55555555-5555-4555-8555-555555555555'
      )
      expect(pty.isLive(id)).toBe(false)
      expect(db2.getRecoveryEntry(id)).toBeUndefined()
    }
    expect(spawned).toEqual([])
  })

  it('restores the original session_id on restart for running, idle, and stopped nodes alike', () => {
    const db = openDb()
    const seeded = seedNodes(db)
    db.upsertPreset({
      id: 'wrapper-claude',
      base_preset_id: 'claude',
      display_name: 'Wrapper Claude',
      command: '/opt/team/claude-wrapper',
      args: [],
    })
    db.updateNode(seeded.idle.id, {
      preset_id: 'wrapper-claude',
      startup_command: 'env -u CLAUDE_CODE_CHILD_SESSION /opt/team/claude-wrapper',
    })

    for (const [nodeId, expectedSession] of [
      [seeded.running.id, '22222222-2222-4222-8222-222222222222'],
      [seeded.idle.id, '33333333-3333-4333-8333-333333333333'],
      [seeded.stopped.id, '44444444-4444-4444-8444-444444444444'],
      [seeded.stoppedWrapper.id, '55555555-5555-4555-8555-555555555555'],
    ] as const) {
      const node = db.getNode(nodeId)
      expect(node).toBeDefined()
      if (!node) continue
      const launch = buildNodeLaunch(db, node, { resume: true })
      expect(launch.freshSessionId).toBeNull()
      const joined = launch.args.join(' ')
      expect(joined).toContain(`--resume ${expectedSession}`)
      expect(joined).not.toContain('--session-id')
      expect(db.getNode(node.id)?.session_id).toBe(expectedSession)
    }
  })
})
