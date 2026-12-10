import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SRC_DIR = join(REPO_ROOT, 'src')

type ProcessArea = 'shared' | 'kernel' | 'cli' | 'main' | 'preload' | 'renderer' | 'ui'

interface ImportRef {
  spec: string
  typeOnly: boolean
}

const listSourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) return listSourceFiles(full)
    return /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry) ? [full] : []
  })

const stripComments = (code: string): string =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const extractModuleSpecifiers = (source: string): ImportRef[] => {
  const code = stripComments(source)
  const refs: ImportRef[] = []
  for (const m of code.matchAll(/\b(import|export)\s+(?:([^"'`]*?)\s+from\s+)?['"]([^'"]+)['"]/g)) {
    const clause = m[2] ?? ''
    if (m[3]) refs.push({ spec: m[3], typeOnly: /^\s*type\b/.test(clause) })
  }
  for (const m of code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (m[1]) refs.push({ spec: m[1], typeOnly: false })
  }
  for (const m of code.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (m[1]) refs.push({ spec: m[1], typeOnly: false })
  }
  return refs
}

const isElectron = (spec: string) => spec === 'electron' || spec.startsWith('electron/')
const isNodeBuiltin = (spec: string) => spec.startsWith('node:')

const resolveArea = (fromFile: string, spec: string): ProcessArea | null => {
  if (!spec.startsWith('.')) return null
  const rel = relative(SRC_DIR, resolve(dirname(fromFile), spec))
  const area = rel.split(/[\\/]/)[0]
  return area === 'shared' ||
    area === 'kernel' ||
    area === 'cli' ||
    area === 'main' ||
    area === 'preload' ||
    area === 'renderer' ||
    area === 'ui'
    ? area
    : null
}

const RULES: Record<ProcessArea, (fromFile: string, ref: ImportRef) => boolean> = {
  shared: (fromFile, ref) => {
    const area = resolveArea(fromFile, ref.spec)
    return isElectron(ref.spec) || isNodeBuiltin(ref.spec) || (area !== null && area !== 'shared')
  },
  kernel: (fromFile, ref) => {
    const area = resolveArea(fromFile, ref.spec)
    return (
      isElectron(ref.spec) ||
      area === 'main' ||
      area === 'preload' ||
      area === 'renderer' ||
      area === 'ui' ||
      area === 'cli'
    )
  },
  cli: (fromFile, ref) => {
    const area = resolveArea(fromFile, ref.spec)
    return (
      isElectron(ref.spec) ||
      area === 'main' ||
      area === 'preload' ||
      area === 'renderer' ||
      area === 'ui'
    )
  },
  main: () => false,
  preload: (fromFile, ref) => {
    const area = resolveArea(fromFile, ref.spec)
    return isNodeBuiltin(ref.spec) || (area !== null && area !== 'shared')
  },
  renderer: (fromFile, ref) => {
    if (ref.typeOnly) return false
    const area = resolveArea(fromFile, ref.spec)
    return (
      isElectron(ref.spec) ||
      isNodeBuiltin(ref.spec) ||
      area === 'kernel' ||
      area === 'main' ||
      area === 'preload' ||
      area === 'cli'
    )
  },
  ui: (fromFile, ref) => {
    if (ref.typeOnly) return false
    const area = resolveArea(fromFile, ref.spec)
    return (
      isElectron(ref.spec) ||
      isNodeBuiltin(ref.spec) ||
      area === 'kernel' ||
      area === 'main' ||
      area === 'preload' ||
      area === 'cli'
    )
  },
}

describe('process boundaries (source imports)', () => {
  for (const area of ['shared', 'kernel', 'cli', 'preload', 'renderer', 'ui'] as const) {
    it(`enforces runtime import boundaries for src/${area}/`, () => {
      const violations: string[] = []
      for (const file of listSourceFiles(join(SRC_DIR, area))) {
        const rel = relative(REPO_ROOT, file)
        for (const ref of extractModuleSpecifiers(readFileSync(file, 'utf8'))) {
          if (RULES[area](file, ref)) violations.push(`${rel} -> ${ref.spec}`)
        }
      }
      expect(violations).toEqual([])
    })
  }

  it('extracts static, dynamic, and CommonJS specifiers while ignoring comments', () => {
    const sample = `
      // import 'electron'
      /* require('node:fs') */
      import { app } from 'electron'
      import type { Foo } from "../../preload/index.ts"
      export * from './local.ts'
      const lazy = await import("ws")
      const cjs = require('node:sqlite')
    `
    expect(extractModuleSpecifiers(sample)).toEqual([
      { spec: 'electron', typeOnly: false },
      { spec: '../../preload/index.ts', typeOnly: true },
      { spec: './local.ts', typeOnly: false },
      { spec: 'ws', typeOnly: false },
      { spec: 'node:sqlite', typeOnly: false },
    ])
  })
})
