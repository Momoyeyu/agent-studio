import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runGit } from '../../src/kernel/git-info.ts'
import { runReadonlyGit } from '../../src/kernel/node-diff-git.ts'

const { execFileMock, execFileSyncMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  execFileSyncMock: vi.fn(),
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFile: execFileMock, execFileSync: execFileSyncMock }
})

type EnvOption = { env?: NodeJS.ProcessEnv }
type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void

const capturedEnvKeys: string[][] = []

beforeEach(() => {
  capturedEnvKeys.length = 0
  execFileSyncMock.mockReset()
  execFileMock.mockReset()
  execFileSyncMock.mockImplementation((_file: string, _args: string[], options?: EnvOption) => {
    capturedEnvKeys.push(Object.keys(options?.env ?? {}))
    return ''
  })
  execFileMock.mockImplementation(
    (
      _file: string,
      _args: string[],
      options: EnvOption | undefined,
      callback: ExecFileCallback
    ) => {
      capturedEnvKeys.push(Object.keys(options?.env ?? {}))
      callback(null, '', '')
    }
  )
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('git launch environments', () => {
  it('passes no AGENT_STUDIO_* keys to git helpers', async () => {
    vi.stubEnv('AGENT_STUDIO_TOKEN', 'x')
    vi.stubEnv('AGENT_STUDIO_URL', 'x')

    runGit('/repo', ['status', '--porcelain'])
    await runReadonlyGit('/repo', ['status', '--porcelain=v1', '-z'])

    expect(execFileSyncMock).toHaveBeenCalledTimes(1)
    expect(execFileMock).toHaveBeenCalledTimes(1)
    expect(capturedEnvKeys).toHaveLength(2)
    for (const keys of capturedEnvKeys) {
      expect(keys.some((key) => key.startsWith('AGENT_STUDIO_'))).toBe(false)
    }
  })
})
