import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  COMPACT_HEADER_BREAKPOINT_PX,
  HEADER_NODE_CLUSTER_CLASSES,
  isCompactHeaderWidth,
  resolveRestartPlacement,
  resolveTitlebarInset,
  WINDOWS_CAPTION_INSET_PX,
} from '../../src/renderer/src/components/header-layout.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const APP_HEADER_TSX = readFileSync(
  join(REPO_ROOT, 'src/renderer/src/components/AppHeader.tsx'),
  'utf8'
)
const NODE_ACTIONS_TSX = readFileSync(
  join(REPO_ROOT, 'src/renderer/src/components/NodeActions.tsx'),
  'utf8'
)

describe('isCompactHeaderWidth', () => {
  it('treats an unmeasured header as non-compact to avoid an initial-layout flash', () => {
    expect(isCompactHeaderWidth(null)).toBe(false)
  })

  it('matches the 600px @container breakpoint boundary', () => {
    expect(COMPACT_HEADER_BREAKPOINT_PX).toBe(600)
    expect(isCompactHeaderWidth(0)).toBe(true)
    expect(isCompactHeaderWidth(480)).toBe(true)
    expect(isCompactHeaderWidth(599.5)).toBe(true)
    expect(isCompactHeaderWidth(600)).toBe(false)
    expect(isCompactHeaderWidth(720)).toBe(false)
    expect(isCompactHeaderWidth(896)).toBe(false)
  })
})

describe('resolveRestartPlacement', () => {
  it('shows restart inline only (not in the overflow menu) at 600px and wider', () => {
    for (const width of [null, 600, 720, 895, 1100]) {
      expect(resolveRestartPlacement(true, isCompactHeaderWidth(width))).toEqual({
        isInlineRestartVisible: true,
        isMenuRestartVisible: false,
      })
    }
  })

  it('shows restart in the overflow menu only below 600px', () => {
    for (const width of [0, 420, 599]) {
      expect(resolveRestartPlacement(true, isCompactHeaderWidth(width))).toEqual({
        isInlineRestartVisible: false,
        isMenuRestartVisible: true,
      })
    }
  })

  it('never shows both or neither for live nodes, and hides both when not live', () => {
    for (const isLive of [true, false]) {
      for (const width of [null, 320, 599, 600, 896, 1280]) {
        const { isInlineRestartVisible, isMenuRestartVisible } = resolveRestartPlacement(
          isLive,
          isCompactHeaderWidth(width)
        )
        if (!isLive) {
          expect(isInlineRestartVisible).toBe(false)
          expect(isMenuRestartVisible).toBe(false)
        } else {
          expect(isInlineRestartVisible).not.toBe(isMenuRestartVisible)
        }
      }
    }
  })

  it('drives NodeActions restart from measured state instead of Portal-broken 600px queries', () => {
    expect(NODE_ACTIONS_TSX).not.toContain('@[600px]')
    expect(NODE_ACTIONS_TSX).toContain('resolveRestartPlacement')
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

  it('makes the node name the only shrinkable item without stretching short names', () => {
    const nameClasses = classesOf(HEADER_NODE_CLUSTER_CLASSES.nodeName)
    expect(nameClasses).toEqual(
      expect.arrayContaining([
        'min-w-0',
        'truncate',
        'max-w-[140px]',
        '@[600px]:max-w-[180px]',
        '@[896px]:max-w-[220px]',
      ])
    )
    expect(nameClasses).not.toContain('flex-1')
    expect(nameClasses).not.toContain('shrink-0')
  })

  it('keeps the icon, role badge, config badges, and status dot non-shrinking', () => {
    for (const fixedClasses of [
      HEADER_NODE_CLUSTER_CLASSES.fixedItem,
      HEADER_NODE_CLUSTER_CLASSES.badges,
    ]) {
      expect(classesOf(fixedClasses)).toContain('shrink-0')
      expect(classesOf(fixedClasses)).not.toContain('min-w-0')
    }
  })

  it('wires every AppHeader node-cluster sibling to the shared layout contract', () => {
    const clusterStart = APP_HEADER_TSX.indexOf('{node ? (')
    const clusterEnd = APP_HEADER_TSX.indexOf('<NodeActions')
    expect(clusterStart).toBeGreaterThan(-1)
    expect(clusterEnd).toBeGreaterThan(clusterStart)
    const clusterTsx = APP_HEADER_TSX.slice(clusterStart, clusterEnd)

    expect(clusterTsx).toContain('HEADER_NODE_CLUSTER_CLASSES.row')
    expect(clusterTsx).toContain('HEADER_NODE_CLUSTER_CLASSES.nodeName')
    expect(clusterTsx).toContain('HEADER_NODE_CLUSTER_CLASSES.badges')
    expect(clusterTsx.match(/HEADER_NODE_CLUSTER_CLASSES\.fixedItem/g)).toHaveLength(3)
  })
})
