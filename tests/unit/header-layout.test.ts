import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  COMPACT_HEADER_BREAKPOINT_PX,
  isCompactHeaderWidth,
  resolveRestartPlacement,
} from '../../src/renderer/src/components/header-layout.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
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
