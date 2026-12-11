import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SETTINGS_SIDEBAR_CLASSES } from '../../src/renderer/src/components/settings/settings-sections.ts'
import { cn } from '../../src/ui/cn.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SETTINGS_VIEW_TSX = readFileSync(
  join(REPO_ROOT, 'src/renderer/src/components/settings/SettingsView.tsx'),
  'utf8'
)
const TOKENS_CSS = readFileSync(join(REPO_ROOT, 'src/ui/tokens.css'), 'utf8')

const FONT_WEIGHT_CLASS: Record<string, number> = {
  'font-normal': 400,
  'font-medium': 500,
  'font-semibold': 600,
  'font-bold': 700,
}

const fontSizePx = (classes: string): number => {
  const match = classes.match(/(?:^|\s)text-\[(\d+(?:\.\d+)?)px\](?:\s|$)/)
  expect(match).not.toBeNull()
  return Number(match?.[1])
}

const fontWeight = (classes: string): number => {
  const weights = classes
    .split(/\s+/)
    .map((cls) => FONT_WEIGHT_CLASS[cls])
    .filter((w): w is number => typeof w === 'number')
  expect(weights).toHaveLength(1)
  return weights[0] ?? 0
}

const spacingRem = (classes: string, prefix: string): number => {
  const match = classes.match(new RegExp(`(?:^|\\s)${prefix}-(\\d+(?:\\.\\d+)?)(?:\\s|$)`))
  expect(match).not.toBeNull()
  return Number(match?.[1]) * 4
}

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

type RGB = [number, number, number]

const parseColor = (raw: string): { rgb: RGB; alpha: number } => {
  if (raw.startsWith('#')) {
    const value = Number.parseInt(raw.slice(1), 16)
    return { rgb: [(value >> 16) & 255, (value >> 8) & 255, value & 255], alpha: 1 }
  }
  const match = raw.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/)
  expect(match).not.toBeNull()
  return {
    rgb: [Number(match?.[1]), Number(match?.[2]), Number(match?.[3])],
    alpha: match?.[4] === undefined ? 1 : Number(match[4]),
  }
}

const linearize = (channel: number): number => {
  const srgb = channel / 255
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
}

const contrastOnPanel = (tokens: Record<string, string>, labelToken: string, alphaScale = 1) => {
  const panel = parseColor(tokens['--as-bg-panel'] ?? '')
  const label = parseColor(tokens[labelToken] ?? '')
  const alpha = label.alpha * alphaScale
  const blended = label.rgb.map((c, i) => c * alpha + (panel.rgb[i] ?? 0) * (1 - alpha))
  const lum = (rgb: RGB | number[]) =>
    0.2126 * linearize(rgb[0] ?? 0) +
    0.7152 * linearize(rgb[1] ?? 0) +
    0.0722 * linearize(rgb[2] ?? 0)
  const l1 = lum(blended)
  const l2 = lum(panel.rgb)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

describe('settings sidebar typography and visual hierarchy contract', () => {
  it('keeps group captions visibly smaller and lighter than nav items', () => {
    const captionSize = fontSizePx(SETTINGS_SIDEBAR_CLASSES.groupLabel)
    const itemSize = fontSizePx(SETTINGS_SIDEBAR_CLASSES.navItem)
    const captionWeight = fontWeight(SETTINGS_SIDEBAR_CLASSES.groupLabel)
    const inactiveWeight = fontWeight(SETTINGS_SIDEBAR_CLASSES.navItem)
    const activeWeight = fontWeight(SETTINGS_SIDEBAR_CLASSES.navItemActive)

    expect(captionSize).toBeLessThanOrEqual(11)
    expect(itemSize).toBeGreaterThanOrEqual(13)
    expect(itemSize - captionSize).toBeGreaterThanOrEqual(2.5)

    expect(captionWeight).toBe(400)
    expect(inactiveWeight).toBe(400)
    expect(activeWeight).toBeGreaterThan(captionWeight)
    expect(SETTINGS_SIDEBAR_CLASSES.groupLabel).not.toMatch(/font-(medium|semibold|bold)/)
    expect(SETTINGS_SIDEBAR_CLASSES.groupLabel).toContain('tracking-[0.08em]')
  })

  it('resolves active nav item font weight through cn() without conflicting classes', () => {
    const activeClasses = cn(
      SETTINGS_SIDEBAR_CLASSES.navItem,
      SETTINGS_SIDEBAR_CLASSES.navItemActive
    )
    expect(activeClasses).not.toContain('font-normal')
    expect(fontWeight(activeClasses)).toBe(500)
    const inactiveClasses = cn(
      SETTINGS_SIDEBAR_CLASSES.navItem,
      SETTINGS_SIDEBAR_CLASSES.navItemInactive
    )
    expect(fontWeight(inactiveClasses)).toBe(400)
  })

  it('separates groups with clear top spacing and aligns the ungrouped footer block', () => {
    expect(spacingRem(SETTINGS_SIDEBAR_CLASSES.group, 'mt')).toBeGreaterThanOrEqual(32)
    expect(SETTINGS_SIDEBAR_CLASSES.group).toContain('first:mt-2')
    expect(spacingRem(SETTINGS_SIDEBAR_CLASSES.groupLabel, 'pb')).toBeGreaterThanOrEqual(4)
    expect(spacingRem(SETTINGS_SIDEBAR_CLASSES.ungrouped, 'mt')).toBe(
      spacingRem(SETTINGS_SIDEBAR_CLASSES.group, 'mt')
    )
  })

  it('wires SettingsView to the shared sidebar class contract', () => {
    for (const key of [
      'group',
      'groupLabel',
      'groupItems',
      'ungrouped',
      'navItem',
      'navItemActive',
      'navItemInactive',
    ] as const) {
      expect(SETTINGS_VIEW_TSX).toContain(`SETTINGS_SIDEBAR_CLASSES.${key}`)
    }
  })

  it('keeps caption contrast legible yet subordinate to nav items in both themes', () => {
    const dark = parseThemeBlock(':root')
    const light = parseThemeBlock('[data-theme="light"]')

    const darkCaption = contrastOnPanel(dark, '--as-label-tertiary')
    const darkItem = contrastOnPanel(dark, '--as-label-secondary')
    const darkActive = contrastOnPanel(dark, '--as-label-primary')

    // [[data-theme=light]_&]:text-ink/55 scales --as-label-primary alpha (0.92) by 0.55.
    expect(SETTINGS_SIDEBAR_CLASSES.groupLabel).toContain('text-faint')
    expect(SETTINGS_SIDEBAR_CLASSES.groupLabel).toContain('[[data-theme=light]_&]:text-ink/55')
    const lightCaption = contrastOnPanel(light, '--as-label-primary', 0.55)
    const lightItem = contrastOnPanel(light, '--as-label-secondary')
    const lightActive = contrastOnPanel(light, '--as-label-primary')

    for (const [caption, item, active] of [
      [darkCaption, darkItem, darkActive],
      [lightCaption, lightItem, lightActive],
    ] as const) {
      expect(caption).toBeGreaterThanOrEqual(3.2)
      expect(item - caption).toBeGreaterThanOrEqual(1.4)
      expect(active).toBeGreaterThan(item)
    }
  })
})
