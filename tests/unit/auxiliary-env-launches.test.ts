import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runGit } from '../../src/kernel/git-info.ts'
import { runReadonlyGit } from '../../src/kernel/node-diff-git.ts'

const KERNEL_DIR = resolve(import.meta.dirname, '../../src/kernel')
const dirs: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const kernelSources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return kernelSources(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })

describe('auxiliary processes never inherit Studio control variables', () => {
  // The desktop starts the kernel with AGENT_STUDIO_MASTER_TOKEN in its environment, so a child
  // built from a raw copy of it could drive the whole desktop. Side processes use
  // auxiliaryProcessEnv(); agent PTYs build their own environment.
  it('builds no child environment from a raw copy of the kernel environment', () => {
    const offenders = kernelSources(KERNEL_DIR)
      .filter((file) => /\.\.\.process\.env\b/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(KERNEL_DIR, file))
    expect(offenders).toEqual([])
  })

  it.skipIf(process.platform === 'win32')(
    'keeps Studio tokens from programs a repository configures for git',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'studio-aux-git-'))
      dirs.push(dir)
      const repo = join(dir, 'repo')
      const dump = join(dir, 'env-dump.txt')
      const hook = join(dir, 'hook.sh')
      writeFileSync(
        hook,
        `#!/bin/sh\nenv >> '${dump}'\necho '--- run' >> '${dump}'\nprintf '\\0'\n`
      )
      chmodSync(hook, 0o755)
      execFileSync('git', ['init', '-q', repo])
      execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', hook])
      writeFileSync(join(repo, 'file.txt'), 'changed\n')
      vi.stubEnv('AGENT_STUDIO_MASTER_TOKEN', 'master-secret')
      vi.stubEnv('AGENT_STUDIO_TOKEN', 'node-secret')
      vi.stubEnv('AGENT_STUDIO_URL', 'http://127.0.0.1:1')

      runGit(repo, ['status', '--porcelain'])
      await runReadonlyGit(repo, ['status', '--porcelain=v1', '-z'])

      const dumped = readFileSync(dump, 'utf8')
      expect(dumped.match(/--- run/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
      expect(dumped).not.toContain('master-secret')
      expect(dumped).not.toContain('node-secret')
      expect(dumped).not.toMatch(/^AGENT_STUDIO_/m)
      expect(dumped).toMatch(/^GIT_TERMINAL_PROMPT=0$/m)
    }
  )
})
