import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { captureSessionId } from '../../src/kernel/session-capture.ts'

const tempDirs: string[] = []
afterEach(() => {
  delete process.env.CODEX_HOME
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session capture', () => {
  it('extracts the trailing UUID from Codex rollout files', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'studio-codex-'))
    tempDirs.push(codexHome)
    process.env.CODEX_HOME = codexHome
    const sessionDir = join(codexHome, 'sessions', '2026', '12', '07')
    mkdirSync(sessionDir, { recursive: true })
    const uuid = '123e4567-e89b-42d3-a456-426614174000'

    let captured: string | null = null
    const controller = new AbortController()
    const pending = captureSessionId({
      spec: { kind: 'glob-newest', pattern: '~/.codex/sessions/**/*.jsonl' },
      cwd: '/tmp/project',
      startedAt: Date.now(),
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => {
        captured = id
      },
    })

    await new Promise((r) => setTimeout(r, 350))
    writeFileSync(join(sessionDir, `rollout-2026-12-07T10-00-00-${uuid}.jsonl`), '{}\n')
    await pending
    expect(captured).toBe(uuid)
  })
})
