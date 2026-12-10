import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const TOKENS_CSS = readFileSync(join(REPO_ROOT, 'src/ui/tokens.css'), 'utf8')
const TERMINAL_VIEW_TSX = readFileSync(
  join(REPO_ROOT, 'src/renderer/src/components/TerminalView.tsx'),
  'utf8'
)

const ANSI_HUES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const
const CHROMATIC_HUES = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan'] as const

const parseThemeBlock = (selector: string): Record<string, string> => {
  const start = TOKENS_CSS.indexOf(`${selector} {`)
  expect(start).toBeGreaterThanOrEqual(0)
  const end = TOKENS_CSS.indexOf('\n}', start)
  expect(end).toBeGreaterThan(start)
  const tokens: Record<string, string> = {}
  for (const line of TOKENS_CSS.slice(start, end).split('\n')) {
    const match = line.match(/^\s*(--as-[a-z0-9-]+):\s*([^;]+);/)
    if (match?.[1] && match[2]) tokens[match[1]] = match[2].trim()
  }
  return tokens
}

const relativeLuminance = (hex: string): number => {
  const value = Number.parseInt(hex.slice(1), 16)
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
    const srgb = channel / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0)
}

const contrastRatio = (a: string, b: string): number => {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

const THEMES = [
  { name: 'dark', tokens: parseThemeBlock(':root') },
  { name: 'light', tokens: parseThemeBlock('[data-theme="light"]') },
] as const

describe('terminal ANSI palette tokens', () => {
  it('wires all 16 ANSI slots in readTerminalTheme to their own semantic tokens', () => {
    for (const hue of ANSI_HUES) {
      expect(TERMINAL_VIEW_TSX).toContain(`token('--as-term-${hue}')`)
      expect(TERMINAL_VIEW_TSX).toContain(`token('--as-term-bright-${hue}')`)
    }
  })

  for (const { name, tokens } of THEMES) {
    describe(`${name} theme`, () => {
      it('defines distinct normal and bright hex colors for all 8 ANSI hues', () => {
        for (const hue of ANSI_HUES) {
          const normal = tokens[`--as-term-${hue}`]
          const bright = tokens[`--as-term-bright-${hue}`]
          expect(normal).toMatch(/^#[0-9a-f]{6}$/i)
          expect(bright).toMatch(/^#[0-9a-f]{6}$/i)
          expect(bright?.toLowerCase(), `${name} bright${hue} aliases normal`).not.toBe(
            normal?.toLowerCase()
          )
        }
      })

      it('keeps chromatic, white, brightWhite, brightBlack, and fg readable on the terminal background', () => {
        const bg = tokens['--as-bg-terminal'] ?? ''
        expect(bg).toMatch(/^#[0-9a-f]{6}$/i)
        expect(contrastRatio(tokens['--as-term-fg'] ?? '', bg)).toBeGreaterThanOrEqual(12)
        for (const hue of CHROMATIC_HUES) {
          expect(
            contrastRatio(tokens[`--as-term-${hue}`] ?? '', bg),
            `${name} ${hue} on ${bg}`
          ).toBeGreaterThanOrEqual(4.5)
          expect(
            contrastRatio(tokens[`--as-term-bright-${hue}`] ?? '', bg),
            `${name} bright${hue} on ${bg}`
          ).toBeGreaterThanOrEqual(4.5)
          expect(
            contrastRatio(
              tokens[`--as-term-${hue}`] ?? '',
              tokens[`--as-term-bright-${hue}`] ?? ''
            ),
            `${name} ${hue} vs bright${hue}`
          ).toBeGreaterThanOrEqual(1.25)
        }
        for (const slot of ['white', 'bright-white', 'bright-black']) {
          expect(
            contrastRatio(tokens[`--as-term-${slot}`] ?? '', bg),
            `${name} ${slot} on ${bg}`
          ).toBeGreaterThanOrEqual(4.5)
        }
      })

      it('keeps ANSI black legible against the terminal background and on bright fills', () => {
        const bg = tokens['--as-bg-terminal'] ?? ''
        const black = tokens['--as-term-black'] ?? ''
        expect(contrastRatio(black, bg)).toBeGreaterThanOrEqual(2)
        const brightFills = ['bright-yellow', 'bright-green', 'bright-cyan']
        if (name === 'dark') brightFills.push('bright-white')
        const minFillContrast = name === 'dark' ? 4.5 : 3
        for (const fill of brightFills) {
          expect(
            contrastRatio(black, tokens[`--as-term-${fill}`] ?? ''),
            `${name} black on ${fill}`
          ).toBeGreaterThanOrEqual(minFillContrast)
        }
      })
    })
  }

  it('makes bright colors more luminous than normal colors in the dark theme', () => {
    const dark = THEMES[0].tokens
    for (const hue of CHROMATIC_HUES) {
      expect(relativeLuminance(dark[`--as-term-bright-${hue}`] ?? '')).toBeGreaterThan(
        relativeLuminance(dark[`--as-term-${hue}`] ?? '')
      )
    }
  })
})
