import { describe, expect, it } from 'vitest'
import {
  buildSwitchHandoffSubmit,
  getSwitchHandoffError,
  hasSwitchHandoffHistory,
  resolveSwitchSourceSessionId,
  SWITCH_HANDOFF_NO_HISTORY_MESSAGE,
  type SwitchHandoffHistoryInput,
} from '../../src/renderer/src/switch-handoff.ts'
import { stripSessionResumeArgs } from '../../src/shared/handoff-command.ts'

const UUID = '11111111-2222-4333-8444-555555555555'
const OTHER_UUID = '99999999-8888-4777-8666-555555555555'

const emptyHistory: SwitchHandoffHistoryInput = {
  sessionId: null,
  startupCommand: null,
  status: 'stopped',
  lastActiveAt: null,
  exitCode: null,
  unreadCount: 0,
  terminalTotalChars: 0,
  terminalData: '',
}

describe('resolveSwitchSourceSessionId', () => {
  it('prefers the stored session_id and falls back to the startup command like the kernel', () => {
    expect(resolveSwitchSourceSessionId(`  ${UUID}  `, `claude --resume ${OTHER_UUID}`)).toBe(UUID)
    expect(resolveSwitchSourceSessionId('   ', `claude --resume ${UUID}`)).toBe(UUID)
    expect(resolveSwitchSourceSessionId(null, `bash -lc "claude --resume ${UUID}"`)).toBe(UUID)
    expect(resolveSwitchSourceSessionId(null, 'claude --model sonnet')).toBeNull()
    expect(resolveSwitchSourceSessionId(null, null)).toBeNull()
  })
})

describe('hasSwitchHandoffHistory', () => {
  it('treats a never-started stopped node without session, logs, or messages as ineligible', () => {
    expect(hasSwitchHandoffHistory(emptyHistory)).toBe(false)
    expect(
      hasSwitchHandoffHistory({
        ...emptyHistory,
        sessionId: '   ',
        startupCommand: 'claude --model sonnet',
        terminalTotalChars: null,
        terminalData: '   \r\n  ',
      })
    ).toBe(false)
  })

  it('accepts any session, terminal output, persisted activity, exit code, unread message, or live status', () => {
    expect(hasSwitchHandoffHistory({ ...emptyHistory, sessionId: UUID })).toBe(true)
    expect(
      hasSwitchHandoffHistory({ ...emptyHistory, startupCommand: `codex resume ${UUID}` })
    ).toBe(true)
    expect(hasSwitchHandoffHistory({ ...emptyHistory, terminalTotalChars: 128 })).toBe(true)
    expect(hasSwitchHandoffHistory({ ...emptyHistory, terminalData: 'FAKE READY' })).toBe(true)
    expect(hasSwitchHandoffHistory({ ...emptyHistory, lastActiveAt: 1700000000000 })).toBe(true)
    expect(hasSwitchHandoffHistory({ ...emptyHistory, status: 'exited', exitCode: 0 })).toBe(true)
    expect(hasSwitchHandoffHistory({ ...emptyHistory, unreadCount: 2 })).toBe(true)
    for (const status of ['starting', 'running', 'idle'] as const) {
      expect(hasSwitchHandoffHistory({ ...emptyHistory, status })).toBe(true)
    }
  })
})

describe('getSwitchHandoffError', () => {
  const activeHistory: SwitchHandoffHistoryInput = {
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

  it('reports missing predecessor history before checking target fields, matching validateSwitchRequest', () => {
    expect(getSwitchHandoffError({ ...base, history: emptyHistory })).toBe(
      SWITCH_HANDOFF_NO_HISTORY_MESSAGE
    )
    expect(
      getSwitchHandoffError({
        ...base,
        history: { ...emptyHistory, terminalTotalChars: 42 },
      })
    ).toBeNull()
  })

  it('allows a blank Session ID for a fresh session or a different Session ID, and rejects the same one', () => {
    expect(getSwitchHandoffError(base)).toBeNull()
    expect(getSwitchHandoffError({ ...base, nextSessionId: OTHER_UUID })).toBeNull()
    expect(getSwitchHandoffError({ ...base, nextSessionId: ` ${UUID} ` })).toMatch(/同一个会话/)

    expect(
      getSwitchHandoffError({
        ...base,
        history: { ...emptyHistory, startupCommand: `claude --resume ${UUID}`, lastActiveAt: 1 },
        nextSessionId: UUID,
      })
    ).toMatch(/同一个会话/)
  })

  it('keeps custom-command stripping previews and boundary guards active by default', () => {
    const resumable = `claude --resume ${UUID} --model sonnet`
    expect(
      getSwitchHandoffError({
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
        getSwitchHandoffError({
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
        getSwitchHandoffError({
          ...base,
          usingCustomCommand: true,
          nextStartupCommand: blocked,
        })
      ).toBeTruthy()
    }
  })
})

describe('buildSwitchHandoffSubmit', () => {
  it('always submits handoff mode with no manual note and restarts into the target session', () => {
    expect(
      buildSwitchHandoffSubmit({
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
      buildSwitchHandoffSubmit({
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
      buildSwitchHandoffSubmit({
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
