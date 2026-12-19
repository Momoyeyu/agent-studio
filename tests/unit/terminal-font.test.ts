import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { TERMINAL_FONT_FAMILY } from '../../src/renderer/src/components/terminal-font.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const RENDERER_SRC = join(REPO_ROOT, 'src/renderer/src')
const readRendererSrc = (rel: string) => readFileSync(join(RENDERER_SRC, rel), 'utf8')

const walkFiles = (dir: string): string[] => {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walkFiles(full))
    else if (/\.(ts|tsx|css)$/.test(entry)) out.push(full)
  }
  return out
}

describe('shared xterm terminal font stack', () => {
  it('is a concrete monospace stack that Canvas 2D ctx.font can parse (no CSS var())', () => {
    expect(TERMINAL_FONT_FAMILY).not.toContain('var(')
    expect(TERMINAL_FONT_FAMILY.endsWith(', monospace')).toBe(true)
    expect(TERMINAL_FONT_FAMILY).toContain('Menlo')
    expect(TERMINAL_FONT_FAMILY).toContain('Consolas')
    expect((TERMINAL_FONT_FAMILY.match(/'/g) ?? []).length % 2).toBe(0)
  })

  it('is shared by both the main terminal session and the chat takeover mirror', () => {
    const session = readRendererSrc('components/terminal-session.ts')
    const takeover = readRendererSrc('components/chat/ChatTakeoverCard.tsx')
    expect(session).toContain("import { TERMINAL_FONT_FAMILY } from './terminal-font.ts'")
    expect(session).toContain('fontFamily: TERMINAL_FONT_FAMILY,')
    expect(takeover).toContain("import { TERMINAL_FONT_FAMILY } from '../terminal-font.ts'")
    expect(takeover).toContain('fontFamily: TERMINAL_FONT_FAMILY,')
  })

  it('leaves zero --as-font-mono references and zero var() fontFamily options in the renderer', () => {
    const offenders: string[] = []
    let fontFamilyOptionCount = 0
    for (const file of walkFiles(RENDERER_SRC)) {
      const text = readFileSync(file, 'utf8')
      const rel = relative(REPO_ROOT, file)
      if (text.includes('as-font-mono')) offenders.push(`${rel}: as-font-mono`)
      for (const match of text.matchAll(/fontFamily:\s*([^,\n]+)/g)) {
        fontFamilyOptionCount += 1
        if ((match[1] ?? '').includes('var(')) offenders.push(`${rel}: ${match[0]}`)
      }
    }
    expect(offenders).toEqual([])
    expect(fontFamilyOptionCount).toBe(2)
  })
})
