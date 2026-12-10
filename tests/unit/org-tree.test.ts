import { describe, expect, it } from 'vitest'
import {
  isTreeRenameTarget,
  RECENT_EXCLUDED_PRESS_WINDOW_MS,
  resolveRenameCommit,
  shouldStartTreeRename,
} from '../../src/renderer/src/components/org-tree-interactions.ts'

interface FakeElement {
  tagName: string
  parentElement: FakeElement | null
  attrs: Record<string, string>
  getAttribute: (name: string) => string | null
}

const el = (
  tagName: string,
  attrs: Record<string, string> = {},
  children: FakeElement[] = []
): FakeElement => {
  const node: FakeElement = {
    tagName: tagName.toUpperCase(),
    parentElement: null,
    attrs,
    getAttribute: (name) => node.attrs[name] ?? null,
  }
  for (const child of children) child.parentElement = node
  return node
}

const buildTreeRow = ({ editing = false }: { editing?: boolean } = {}) => {
  const chevronPath = el('path')
  const chevronSvg = el('svg', {}, [chevronPath])
  const chevron = el('button', { 'aria-label': 'Collapse' }, [chevronSvg])

  const cliImg = el('img')
  const cliIcon = el('span', { 'data-cli-brand': 'claude' }, [cliImg])
  const iconSlot = el('span', {}, [cliIcon])

  const nameText = el('span')
  const crown = el('svg', { 'aria-label': 'Leader' })
  const labelInner = el('span', {}, [nameText, crown])
  const renameInput = el('input', { 'aria-label': 'Rename' })
  const labelSlot = editing ? renameInput : el('span', {}, [labelInner])

  const recruitSvg = el('svg')
  const recruitButton = el('button', { 'aria-label': '招聘子节点' }, [recruitSvg])
  const actions = el('span', {}, [recruitButton])
  const interactionBadge = el('span', { 'data-node-interaction': 'question' }, [el('svg')])
  const unreadBadge = el('span')
  const statusDot = el('span', { role: 'status' })
  const trailingCluster = el('span', { 'data-no-rename': '' }, [
    actions,
    interactionBadge,
    unreadBadge,
    statusDot,
  ])

  const row = el('div', { role: 'treeitem', 'data-node-id': 'n-1' }, [
    chevron,
    iconSlot,
    labelSlot,
    trailingCluster,
  ])

  return {
    row,
    chevron,
    chevronSvg,
    chevronPath,
    cliImg,
    nameText,
    crown,
    labelInner,
    renameInput,
    recruitButton,
    recruitSvg,
    interactionBadge,
    unreadBadge,
    statusDot,
    trailingCluster,
  }
}

describe('org tree rename target detection', () => {
  it('allows double-click rename from node name, role badge, CLI icon, and row blank space', () => {
    const tree = buildTreeRow()

    expect(isTreeRenameTarget(tree.nameText, tree.row)).toBe(true)
    expect(isTreeRenameTarget(tree.labelInner, tree.row)).toBe(true)
    expect(isTreeRenameTarget(tree.crown, tree.row)).toBe(true)
    expect(isTreeRenameTarget(tree.cliImg, tree.row)).toBe(true)
    expect(isTreeRenameTarget(tree.row, tree.row)).toBe(true)
  })

  it('rejects expand/collapse chevron button and its SVG children', () => {
    const tree = buildTreeRow()

    expect(isTreeRenameTarget(tree.chevron, tree.row)).toBe(false)
    expect(isTreeRenameTarget(tree.chevronSvg, tree.row)).toBe(false)
    expect(isTreeRenameTarget(tree.chevronPath, tree.row)).toBe(false)
    expect(shouldStartTreeRename({ target: tree.chevron, currentTarget: tree.row })).toBe(false)
  })

  it('rejects action buttons, right-side badges, and status dot', () => {
    const tree = buildTreeRow()

    expect(isTreeRenameTarget(tree.recruitButton, tree.row)).toBe(false)
    expect(isTreeRenameTarget(tree.recruitSvg, tree.row)).toBe(false)
    expect(isTreeRenameTarget(tree.trailingCluster, tree.row)).toBe(false)
    expect(isTreeRenameTarget(tree.interactionBadge, tree.row)).toBe(false)
    expect(isTreeRenameTarget(tree.unreadBadge, tree.row)).toBe(false)
    expect(isTreeRenameTarget(tree.statusDot, tree.row)).toBe(false)
  })

  it('rejects rename input, other interactive elements, and targets outside the row', () => {
    const tree = buildTreeRow({ editing: true })
    const link = el('a', { href: '#x' }, [])
    const roleButton = el('span', { role: 'button' })
    const editable = el('div', { contenteditable: 'true' })
    const textarea = el('textarea')
    const outside = el('div', {}, [link, roleButton, editable, textarea])

    expect(isTreeRenameTarget(tree.renameInput, tree.row)).toBe(false)
    expect(isTreeRenameTarget(link, tree.row)).toBe(false)
    expect(isTreeRenameTarget(roleButton, tree.row)).toBe(false)
    expect(isTreeRenameTarget(editable, tree.row)).toBe(false)
    expect(isTreeRenameTarget(textarea, tree.row)).toBe(false)
    expect(isTreeRenameTarget(outside, tree.row)).toBe(false)
    expect(isTreeRenameTarget(null, tree.row)).toBe(false)
  })

  it('stops ancestor walk at the row boundary so outer controls do not block rename', () => {
    const tree = buildTreeRow()
    el('button', {}, [tree.row])

    expect(isTreeRenameTarget(tree.nameText, tree.row)).toBe(true)
    expect(isTreeRenameTarget(tree.nameText)).toBe(false)
  })
})

describe('org tree double-click rename guard', () => {
  it('triggers rename on a normal double-click on node label or row blank area', () => {
    const tree = buildTreeRow()

    expect(
      shouldStartTreeRename({ target: tree.nameText, currentTarget: tree.row, now: 10_000 })
    ).toBe(true)
    expect(shouldStartTreeRename({ target: tree.row, currentTarget: tree.row, now: 10_000 })).toBe(
      true
    )
  })

  it('suppresses mixed-target double clicks that involve the chevron', () => {
    const tree = buildTreeRow()
    const pressAt = 5_000

    // Click row then chevron: browser dispatches dblclick on the common ancestor (row).
    expect(
      shouldStartTreeRename({
        target: tree.row,
        currentTarget: tree.row,
        lastExcludedPressAt: pressAt,
        now: pressAt + 120,
      })
    ).toBe(false)

    // Click chevron then row label: dblclick lands on label but first click toggled expand.
    expect(
      shouldStartTreeRename({
        target: tree.nameText,
        currentTarget: tree.row,
        lastExcludedPressAt: pressAt,
        now: pressAt + 250,
      })
    ).toBe(false)
  })

  it('allows rename again after the recent-control-press window has elapsed', () => {
    const tree = buildTreeRow()
    const pressAt = 5_000

    expect(
      shouldStartTreeRename({
        target: tree.nameText,
        currentTarget: tree.row,
        lastExcludedPressAt: pressAt,
        now: pressAt + RECENT_EXCLUDED_PRESS_WINDOW_MS + 50,
      })
    ).toBe(true)
  })

  it('never re-enters rename while already editing or dragging', () => {
    const tree = buildTreeRow({ editing: true })

    expect(
      shouldStartTreeRename({
        target: tree.renameInput,
        currentTarget: tree.row,
        isEditing: true,
      })
    ).toBe(false)
    expect(
      shouldStartTreeRename({
        target: tree.row,
        currentTarget: tree.row,
        isEditing: true,
      })
    ).toBe(false)
    expect(
      shouldStartTreeRename({
        target: tree.row,
        currentTarget: tree.row,
        isDragging: true,
      })
    ).toBe(false)
  })
})

describe('org tree rename commit resolution', () => {
  it('trims draft names and ignores empty or unchanged submissions', () => {
    expect(resolveRenameCommit('Boss', '  Leader-1  ')).toBe('Leader-1')
    expect(resolveRenameCommit('Boss', '   ')).toBeNull()
    expect(resolveRenameCommit('Boss', '')).toBeNull()
    expect(resolveRenameCommit('Boss', '  Boss  ')).toBeNull()
  })
})
