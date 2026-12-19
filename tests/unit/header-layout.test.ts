import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  COMPACT_HEADER_BREAKPOINT_PX,
  HEADER_NODE_CLUSTER_CLASSES,
  isCompactHeaderWidth,
  resolveHandoffPlacement,
  resolveTitlebarInset,
  WINDOWS_CAPTION_INSET_PX,
} from '../../src/renderer/src/components/header-layout.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const readSrc = (rel: string) =>
  readFileSync(join(REPO_ROOT, 'src/renderer/src/components', rel), 'utf8')
const APP_HEADER_TSX = readSrc('AppHeader.tsx')
const NODE_ACTIONS_TSX = readSrc('NodeActions.tsx')
const NODE_BADGES_TSX = readSrc('NodeConfigBadges.tsx')

describe('isCompactHeaderWidth', () => {
  it('treats an unmeasured header as non-compact to avoid an initial-layout flash', () => {
    expect(isCompactHeaderWidth(null)).toBe(false)
  })

  it('matches the 640px breakpoint boundary', () => {
    expect(COMPACT_HEADER_BREAKPOINT_PX).toBe(640)
    expect(isCompactHeaderWidth(0)).toBe(true)
    expect(isCompactHeaderWidth(480)).toBe(true)
    expect(isCompactHeaderWidth(639.5)).toBe(true)
    expect(isCompactHeaderWidth(640)).toBe(false)
    expect(isCompactHeaderWidth(896)).toBe(false)
  })
})

describe('resolveHandoffPlacement', () => {
  it('keeps handoff inline at 640px and wider, and moves it into the overflow menu below 640px', () => {
    for (const width of [null, 640, 896, 1280]) {
      expect(resolveHandoffPlacement(isCompactHeaderWidth(width))).toEqual({
        isInlineHandoffVisible: true,
        isMenuHandoffVisible: false,
      })
    }
    for (const width of [0, 420, 639]) {
      expect(resolveHandoffPlacement(isCompactHeaderWidth(width))).toEqual({
        isInlineHandoffVisible: false,
        isMenuHandoffVisible: true,
      })
    }
  })

  it('keeps low-frequency actions (open folder / settings / delete) inside the overflow menu and restart inline', () => {
    expect(NODE_ACTIONS_TSX).toContain('resolveHandoffPlacement')
    const inlineSlice = NODE_ACTIONS_TSX.slice(
      NODE_ACTIONS_TSX.indexOf('return ('),
      NODE_ACTIONS_TSX.indexOf('<DropdownMenu>')
    )
    expect(inlineSlice).not.toContain('<FolderOpen')
    expect(inlineSlice).not.toContain('<Trash2')
    expect(inlineSlice).not.toContain('<Settings2')
    expect(inlineSlice).toContain('<RotateCw')
    expect(inlineSlice).toContain('aria-label="重启"')
    const menuSlice = NODE_ACTIONS_TSX.slice(NODE_ACTIONS_TSX.indexOf('<DropdownMenuContent'))
    expect(menuSlice).toContain('<FolderOpen')
    expect(menuSlice).not.toContain('<RotateCw')
    expect(menuSlice).toContain('节点设置…')
  })
})

describe('resolveTitlebarInset', () => {
  it('reserves the Windows caption-button strip when WCO geometry is unavailable', () => {
    expect(resolveTitlebarInset('win32', 0)).toBe(WINDOWS_CAPTION_INSET_PX)
    expect(resolveTitlebarInset('darwin', 0)).toBe(0)
    expect(resolveTitlebarInset('linux', 0)).toBe(0)
  })

  it('prefers exact WCO geometry whenever the overlay reports it', () => {
    expect(resolveTitlebarInset('win32', 138)).toBe(138)
    expect(resolveTitlebarInset('linux', 96)).toBe(96)
  })
})

describe('HEADER_NODE_CLUSTER_CLASSES', () => {
  const classesOf = (value: string) => value.split(/\s+/)

  it('gives the node name room to breathe while remaining the only shrinkable item', () => {
    const nameClasses = classesOf(HEADER_NODE_CLUSTER_CLASSES.nodeName)
    expect(nameClasses).toEqual(
      expect.arrayContaining([
        'min-w-0',
        'truncate',
        'max-w-[180px]',
        '@[600px]:max-w-[240px]',
        '@[896px]:max-w-[320px]',
      ])
    )
    expect(nameClasses).not.toContain('flex-1')
    expect(nameClasses).not.toContain('shrink-0')
  })

  it('removes the duplicate CLI text pill and standalone role text from the header cluster', () => {
    const clusterStart = APP_HEADER_TSX.indexOf('{node ? (')
    const clusterEnd = APP_HEADER_TSX.indexOf('<NodeActions')
    const clusterTsx = APP_HEADER_TSX.slice(clusterStart, clusterEnd)

    expect(clusterTsx).toContain('title={cliTooltip}')
    expect(clusterTsx).not.toContain('>{topologyRoleLabel(node.role)}<')
    expect(NODE_BADGES_TSX).not.toContain('>{config.cliLabel}<')
    expect(NODE_BADGES_TSX).not.toContain('min-w-[88px]')
    expect(NODE_BADGES_TSX.match(/@max-\[1200px\]:hidden/g)?.length).toBeGreaterThanOrEqual(3)
  })

  it('keeps the CLI icon, config badges, and status dot non-shrinking', () => {
    for (const fixedClasses of [
      HEADER_NODE_CLUSTER_CLASSES.fixedItem,
      HEADER_NODE_CLUSTER_CLASSES.badges,
    ]) {
      expect(classesOf(fixedClasses)).toContain('shrink-0')
      expect(classesOf(fixedClasses)).not.toContain('min-w-0')
    }
  })
})
