import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const INSTALLER_DIR = join(REPO_ROOT, 'scripts', 'mac-installer')
const SWIFT_TARGET = 'arm64-apple-macos13.0'
const CORE_SOURCES = [
  'InstallerCore.swift',
  'InstallerFlow.swift',
  'KernelLockWait.swift',
  'Localization.swift',
  'RunningAppProbe.swift',
].map((name) => join(INSTALLER_DIR, 'Sources', name))

const LAYOUT_SOURCES = [
  'AppInstaller.swift',
  'BundleCopy.swift',
  'InstallerControls.swift',
  'InstallerCore.swift',
  'InstallerFlow.swift',
  'InstallerTheme.swift',
  'InstallerView.swift',
  'InstallerWindow.swift',
  'KernelLockWait.swift',
  'Localization.swift',
  'RunningAppProbe.swift',
].map((name) => join(INSTALLER_DIR, 'Sources', name))

function compileAndRun(
  sources: string[],
  testFile: string,
  name: string,
  args: string[] = []
): string {
  const outDir = mkdtempSync(join(tmpdir(), `${name}-`))
  const binary = join(outDir, name)
  try {
    execFileSync(
      'swiftc',
      ['-target', SWIFT_TARGET, ...sources, join(INSTALLER_DIR, 'Tests', testFile), '-o', binary],
      { stdio: 'pipe' }
    )
    return execFileSync(binary, args, { encoding: 'utf8' })
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}

describe('macOS installer Swift tests', () => {
  it.skipIf(process.platform !== 'darwin')(
    'compiles and runs InstallerCoreTests (version, decision, kernel lock wait, swap recovery, flow state machine)',
    () => {
      const stdout = compileAndRun(CORE_SOURCES, 'InstallerCoreTests.swift', 'InstallerCoreTests')
      expect(stdout).toContain('InstallerCoreTests: all assertions passed')
    },
    120_000
  )

  it.skipIf(process.platform !== 'darwin')(
    'compiles and runs InstallerLayoutTests (en + zh-Hans wrapping, pill fit, action-area order)',
    () => {
      const stdout = compileAndRun(
        LAYOUT_SOURCES,
        'InstallerLayoutTests.swift',
        'InstallerLayoutTests',
        [join(INSTALLER_DIR, 'Resources')]
      )
      expect(stdout).toContain('InstallerLayoutTests: all assertions passed')
    },
    120_000
  )
})
