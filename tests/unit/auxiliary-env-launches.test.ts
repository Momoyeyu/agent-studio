import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runGit } from '../../src/kernel/git-info.ts'
import { runReadonlyGit } from '../../src/kernel/node-diff-git.ts'

const KERNEL_DIR = resolve(import.meta.dirname, '../../src/kernel')
const dirs: string[] = []

afterEach(() => {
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
    'never starts the file system monitor a repository configures for git',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'studio-aux-git-'))
      dirs.push(dir)
      const repo = join(dir, 'repo')
      const marker = join(dir, 'fsmonitor-started')
      const hook = join(dir, 'fsmonitor.sh')
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`)
      chmodSync(hook, 0o755)
      execFileSync('git', ['init', '-q', repo])
      execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', hook])
      writeFileSync(join(repo, 'file.txt'), 'changed\n')

      runGit(repo, ['status', '--porcelain'])
      const result = await runReadonlyGit(repo, ['status', '--porcelain=v1', '-z'])

      expect(result.code).toBe(0)
      expect(existsSync(marker)).toBe(false)
    }
  )
})
