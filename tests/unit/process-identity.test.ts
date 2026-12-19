import { realpathSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  currentProcessIdentity,
  isSameProcessIdentity,
  normalizeExePath,
  PROCESS_START_TOLERANCE_MS,
  probeProcessIdentity,
} from '../../src/kernel/process-identity.ts'

const NODE_EXE = realpathSync(process.execPath)

describe('isSameProcessIdentity platform rules', () => {
  const expected = { startedAtMs: 1_760_000_000_000, exeRealpath: '/opt/node/bin/node' }

  it('reclaims on start-time drift beyond tolerance on macOS and Windows, fails closed on Linux', () => {
    const drifted = {
      startedAtMs: expected.startedAtMs + 60_000,
      exeRealpath: expected.exeRealpath,
    }
    expect(isSameProcessIdentity(expected, drifted, 'darwin')).toBe(false)
    expect(isSameProcessIdentity(expected, drifted, 'win32')).toBe(false)
    // Linux ps lstart shifts with wall-clock steps, so a matching executable stays fail-closed.
    expect(isSameProcessIdentity(expected, drifted, 'linux')).toBe(true)
    const within = {
      startedAtMs: expected.startedAtMs + PROCESS_START_TOLERANCE_MS,
      exeRealpath: expected.exeRealpath,
    }
    expect(isSameProcessIdentity(expected, within, 'darwin')).toBe(true)
  })

  it('reclaims on executable mismatch on every platform (unambiguous PID reuse)', () => {
    const otherExe = { startedAtMs: expected.startedAtMs, exeRealpath: '/usr/bin/python3' }
    expect(isSameProcessIdentity(expected, otherExe, 'darwin')).toBe(false)
    expect(isSameProcessIdentity(expected, otherExe, 'linux')).toBe(false)
    expect(isSameProcessIdentity(expected, otherExe, 'win32')).toBe(false)
  })
})

describe('live probeProcessIdentity', () => {
  it.skipIf(process.platform === 'win32')(
    'resolves this process start time and executable on POSIX',
    () => {
      const probed = probeProcessIdentity(process.pid)
      const self = currentProcessIdentity()
      expect(probed).not.toBeNull()
      expect(Math.abs((probed?.startedAtMs ?? 0) - self.startedAtMs)).toBeLessThanOrEqual(
        PROCESS_START_TOLERANCE_MS
      )
      expect(probed?.exeRealpath).toBe(NODE_EXE)
    }
  )

  it.skipIf(process.platform !== 'win32')(
    'resolves this process start time and executable via Win32_Process on Windows',
    () => {
      // Warm cold PowerShell/CIM startup once on loaded CI runners before asserting.
      probeProcessIdentity(process.pid)
      const probed = probeProcessIdentity(process.pid)
      const self = currentProcessIdentity()
      expect(probed).not.toBeNull()
      expect(Math.abs((probed?.startedAtMs ?? 0) - self.startedAtMs)).toBeLessThanOrEqual(
        PROCESS_START_TOLERANCE_MS
      )
      expect(normalizeExePath(probed?.exeRealpath ?? '', 'win32')).toBe(
        normalizeExePath(NODE_EXE, 'win32')
      )
    },
    20_000
  )
})
