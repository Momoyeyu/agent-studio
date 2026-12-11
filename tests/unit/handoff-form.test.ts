import { describe, expect, it } from 'vitest'
import {
  buildHandoffSubmit,
  getHandoffFormError,
  HANDOFF_NO_HISTORY_MESSAGE,
  type HandoffHistoryInput,
  hasHandoffHistory,
  resolveHandoffSourceSessionId,
} from '../../src/renderer/src/handoff-form.ts'
import { stripSessionResumeArgs } from '../../src/shared/handoff-command.ts'

const UUID = '11111111-2222-4333-8444-555555555555'
const OTHER_UUID = '99999999-8888-4777-8666-555555555555'

const emptyHistory: HandoffHistoryInput = {
  sessionId: null,
  startupCommand: null,
  status: 'stopped',
  lastActiveAt: null,
  exitCode: null,
  unreadCount: 0,
  terminalTotalChars: 0,
  terminalData: '',
}

describe('resolveHandoffSourceSessionId', () => {
  it('prefers the stored session_id and falls back to the startup command like the kernel', () => {
    expect(resolveHandoffSourceSessionId(`  ${UUID}  `, `claude --resume ${OTHER_UUID}`)).toBe(UUID)
    expect(resolveHandoffSourceSessionId('   ', `claude --resume ${UUID}`)).toBe(UUID)
    expect(resolveHandoffSourceSessionId(null, `bash -lc "claude --resume ${UUID}"`)).toBe(UUID)
    expect(resolveHandoffSourceSessionId(null, 'claude --model sonnet')).toBeNull()
    expect(resolveHandoffSourceSessionId(null, null)).toBeNull()
  })
})

describe('hasHandoffHistory', () => {
  it('treats a never-started stopped node without session, logs, or messages as ineligible', () => {
    expect(hasHandoffHistory(emptyHistory)).toBe(false)
    expect(
      hasHandoffHistory({
        ...emptyHistory,
        sessionId: '   ',
        startupCommand: 'claude --model sonnet',
        terminalTotalChars: null,
        terminalData: '   \r\n  ',
      })
    ).toBe(false)
  })

  it('accepts any session, terminal output, persisted activity, exit code, unread message, or live status', () => {
    expect(hasHandoffHistory({ ...emptyHistory, sessionId: UUID })).toBe(true)
    expect(hasHandoffHistory({ ...emptyHistory, startupCommand: `codex resume ${UUID}` })).toBe(
      true
    )
    expect(hasHandoffHistory({ ...emptyHistory, terminalTotalChars: 128 })).toBe(true)
    expect(hasHandoffHistory({ ...emptyHistory, terminalData: 'FAKE READY' })).toBe(true)
    expect(hasHandoffHistory({ ...emptyHistory, lastActiveAt: 1700000000000 })).toBe(true)
    expect(hasHandoffHistory({ ...emptyHistory, status: 'exited', exitCode: 0 })).toBe(true)
    expect(hasHandoffHistory({ ...emptyHistory, unreadCount: 2 })).toBe(true)
    for (const status of ['starting', 'running', 'idle'] as const) {
      expect(hasHandoffHistory({ ...emptyHistory, status })).toBe(true)
    }
  })
})

describe('getHandoffFormError', () => {
  const activeHistory: HandoffHistoryInput = {
    ...emptyHistory,
    sessionId: UUID,
    lastActiveAt: 1700000000000,
  }

  const base = {
    history: activeHistory,
    usingCustomCommand: false,
    nextSessionId: null,
    nextStartupCommand: null,
  }

  it('reports missing predecessor history before checking target fields, matching validateHandoffRequest', () => {
    expect(getHandoffFormError({ ...base, history: emptyHistory })).toBe(HANDOFF_NO_HISTORY_MESSAGE)
    expect(
      getHandoffFormError({
        ...base,
        history: { ...emptyHistory, terminalTotalChars: 42 },
      })
    ).toBeNull()
  })

  it('allows a blank Session ID for a fresh session or a different Session ID, and rejects the same one', () => {
    expect(getHandoffFormError(base)).toBeNull()
    expect(getHandoffFormError({ ...base, nextSessionId: OTHER_UUID })).toBeNull()
    expect(getHandoffFormError({ ...base, nextSessionId: ` ${UUID} ` })).toMatch(/同一个会话/)

    expect(
      getHandoffFormError({
        ...base,
        history: { ...emptyHistory, startupCommand: `claude --resume ${UUID}`, lastActiveAt: 1 },
        nextSessionId: UUID,
      })
    ).toMatch(/同一个会话/)
  })

  it('keeps custom-command stripping previews and boundary guards active by default', () => {
    const resumable = `claude --resume ${UUID} --model sonnet`
    expect(
      getHandoffFormError({
        ...base,
        usingCustomCommand: true,
        nextStartupCommand: resumable,
      })
    ).toBeNull()
    expect(stripSessionResumeArgs(resumable)).toEqual({
      command: 'claude --model sonnet',
      stripped: true,
    })

    for (const benign of [
      'sh -c "claude --model sonnet"',
      'claude --append-system-prompt "use -c carefully"',
      'codex exec resume "the deployment"',
      'powershell -Command "claude" "--model" "sonnet"',
    ]) {
      expect(
        getHandoffFormError({
          ...base,
          usingCustomCommand: true,
          nextStartupCommand: benign,
        })
      ).toBeNull()
    }

    for (const blocked of [
      `bash -lc "claude --resume ${UUID}"`,
      `cmd /c "claude --resume ${UUID}"`,
      'pwsh -Command "claude --continue"',
    ]) {
      expect(
        getHandoffFormError({
          ...base,
          usingCustomCommand: true,
          nextStartupCommand: blocked,
        })
      ).toBeTruthy()
    }
  })
})

describe('buildHandoffSubmit', () => {
  it('always submits handoff mode with no manual note and restarts into the target session', () => {
    expect(
      buildHandoffSubmit({
        presetId: 'claude',
        model: '  claude-sonnet-4-6  ',
        mode: 'auto',
        startupCommand: '   ',
        sessionId: `  ${OTHER_UUID}  `,
      })
    ).toEqual({
      preset_id: 'claude',
      model: 'claude-sonnet-4-6',
      mode: 'auto',
      startup_command: null,
      session_id: OTHER_UUID,
      handoff: true,
      handoff_note: null,
      restart: true,
    })

    expect(
      buildHandoffSubmit({
        presetId: 'codex',
        model: '   ',
        mode: 'plan',
        startupCommand: '',
        sessionId: '   ',
      })
    ).toEqual({
      preset_id: 'codex',
      model: null,
      mode: 'plan',
      startup_command: null,
      session_id: null,
      handoff: true,
      handoff_note: null,
      restart: true,
    })
  })

  it('lets a custom startup command own model, mode, and session arguments', () => {
    expect(
      buildHandoffSubmit({
        presetId: 'claude',
        model: 'ignored-model',
        mode: 'auto',
        startupCommand: `  claude --resume ${UUID} --model sonnet  `,
        sessionId: OTHER_UUID,
      })
    ).toEqual({
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: `claude --resume ${UUID} --model sonnet`,
      session_id: null,
      handoff: true,
      handoff_note: null,
      restart: true,
    })
  })
})
