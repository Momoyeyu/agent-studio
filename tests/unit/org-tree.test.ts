import { describe, expect, it, vi } from 'vitest'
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

const buildRow = () => {
  const labelText = el('span')
  const label = el('span', {}, [labelText])
  const svgPath = el('path')
  const chevron = el('button', {}, [el('svg', {}, [svgPath])])
  const badge = el('span', {}, [el('svg')])
  const actions = el('span', { 'data-no-rename': '' }, [badge])
  const input = el('input')
  const row = el('div', { role: 'treeitem' }, [chevron, label, actions, input])
  return { row, labelText, label, chevron, svgPath, badge, actions, input }
}

describe('org tree rename target detection', () => {
  it('allows double-click rename from label text, label container, and row blank space', () => {
    const t = buildRow()
    expect(isTreeRenameTarget(t.labelText, t.row)).toBe(true)
    expect(isTreeRenameTarget(t.label, t.row)).toBe(true)
    expect(isTreeRenameTarget(t.row, t.row)).toBe(true)
  })

  it('rejects buttons and their nested SVG children, inputs, and data-no-rename clusters', () => {
    const t = buildRow()
    for (const target of [t.chevron, t.svgPath, t.actions, t.badge, t.input]) {
      expect(isTreeRenameTarget(target, t.row)).toBe(false)
    }
    expect(shouldStartTreeRename({ target: t.chevron, currentTarget: t.row })).toBe(false)
  })

  it('rejects interactive roles, links, contenteditable, non-elements, and targets outside the row', () => {
    const t = buildRow()
    for (const target of [
      el('a', { href: '#x' }),
      el('span', { role: 'button' }),
      el('div', { contenteditable: '' }),
      el('div', { contenteditable: 'true' }),
      el('select'),
      el('textarea'),
      el('div'),
      null,
      'text',
    ]) {
      expect(isTreeRenameTarget(target, t.row)).toBe(false)
    }
  })

  it('stops ancestor walk at the row boundary so outer controls do not block rename', () => {
    const t = buildRow()
    el('button', {}, [t.row])
    expect(isTreeRenameTarget(t.labelText, t.row)).toBe(true)
    expect(isTreeRenameTarget(t.labelText)).toBe(false)
  })
})

describe('org tree double-click rename guard', () => {
  it('suppresses mixed-target double clicks within 600ms of an excluded control press', () => {
    const t = buildRow()
    const pressAt = 5_000
    expect(
      shouldStartTreeRename({
        target: t.row,
        currentTarget: t.row,
        lastExcludedPressAt: pressAt,
        now: pressAt,
      })
    ).toBe(false)
    expect(
      shouldStartTreeRename({
        target: t.labelText,
        currentTarget: t.row,
        lastExcludedPressAt: pressAt,
        now: pressAt + RECENT_EXCLUDED_PRESS_WINDOW_MS - 1,
      })
    ).toBe(false)
    expect(
      shouldStartTreeRename({
        target: t.labelText,
        currentTarget: t.row,
        lastExcludedPressAt: pressAt,
        now: pressAt + RECENT_EXCLUDED_PRESS_WINDOW_MS,
      })
    ).toBe(true)
  })

  it('never re-enters rename while already editing or dragging', () => {
    const t = buildRow()
    expect(shouldStartTreeRename({ target: t.input, currentTarget: t.row, isEditing: true })).toBe(
      false
    )
    expect(shouldStartTreeRename({ target: t.row, currentTarget: t.row, isEditing: true })).toBe(
      false
    )
    expect(shouldStartTreeRename({ target: t.row, currentTarget: t.row, isDragging: true })).toBe(
      false
    )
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

const rowEvent = (key = 'Enter', fromChild = false, defaultPrevented = false) => {
  const row = {}
  return {
    key,
    target: fromChild ? {} : row,
    currentTarget: row,
    defaultPrevented,
    preventDefault: vi.fn(),
  }
}

interface TreeItemTestProps {
  depth: number
  label: string
  selected?: boolean
  hasChildren?: boolean
  expanded?: boolean
  editing?: boolean
  onSelect?: () => void
  onToggleExpand?: () => void
  onKeyDown?: () => void
}

const { TreeItem } = await vi.importActual<{
  TreeItem: (props: TreeItemTestProps) => {
    props: {
      onClick: (event: ReturnType<typeof rowEvent>) => void
      onKeyDown: (event: ReturnType<typeof rowEvent>) => void
    }
  }
}>('../../src/ui/TreeItem.tsx')

describe('organization row activation', () => {
  const branchFixture = (initiallyExpanded = false) => {
    let expanded = initiallyExpanded
    const onSelect = vi.fn()
    const onToggleExpand = vi.fn(() => {
      expanded = !expanded
    })
    const render = (props: Partial<TreeItemTestProps> = {}) =>
      TreeItem({
        depth: 0,
        label: 'parent',
        selected: true,
        hasChildren: true,
        expanded,
        onSelect,
        onToggleExpand,
        ...props,
      }).props
    return { render, onSelect, onToggleExpand, isExpanded: () => expanded }
  }

  it.each([true, false])('preserves expanded=%s when switching to a parent', (expanded) => {
    const { render, onSelect, onToggleExpand, isExpanded } = branchFixture(expanded)
    render({ selected: false }).onClick(rowEvent())
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onToggleExpand).not.toHaveBeenCalled()
    expect(isExpanded()).toBe(expanded)

    render({ selected: true }).onClick(rowEvent())
    expect(isExpanded()).toBe(!expanded)
    expect(onToggleExpand).toHaveBeenCalledOnce()
    expect(onSelect).toHaveBeenCalledOnce()
  })

  it('selects an unselected parent on Enter without collapsing it', () => {
    const { render, onSelect, onToggleExpand, isExpanded } = branchFixture(true)
    render({ selected: false }).onKeyDown(rowEvent())
    expect(isExpanded()).toBe(true)
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onToggleExpand).not.toHaveBeenCalled()
  })

  it('toggles the selected branch once per click or Enter without navigating again', () => {
    const { render, onSelect, onToggleExpand, isExpanded } = branchFixture()
    render().onClick(rowEvent())
    expect(isExpanded()).toBe(true)
    render().onClick(rowEvent())
    expect(isExpanded()).toBe(false)
    render().onKeyDown(rowEvent())
    expect(isExpanded()).toBe(true)
    render().onKeyDown(rowEvent())
    expect(isExpanded()).toBe(false)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onToggleExpand).toHaveBeenCalledTimes(4)
  })

  it('keeps leaf and search-forced branches selectable without toggling', () => {
    const { render, onSelect, onToggleExpand } = branchFixture()
    render({ hasChildren: false }).onClick(rowEvent())
    render({ onToggleExpand: undefined }).onKeyDown(rowEvent())
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(onToggleExpand).not.toHaveBeenCalled()
  })

  it('handles arrow disclosure independently and ignores nested control key presses', () => {
    const { render, onSelect, onToggleExpand, isExpanded } = branchFixture()
    const onKeyDown = vi.fn()
    render({ onKeyDown }).onKeyDown(rowEvent('Enter', true))
    render({ onKeyDown }).onKeyDown(rowEvent('F2', true))
    expect(onKeyDown).not.toHaveBeenCalled()

    render({ selected: false }).onKeyDown(rowEvent('ArrowRight'))
    expect(isExpanded()).toBe(true)
    render({ selected: false }).onKeyDown(rowEvent('ArrowRight'))
    render({ selected: false }).onKeyDown(rowEvent('ArrowLeft'))
    expect(isExpanded()).toBe(false)
    render({ selected: false }).onKeyDown(rowEvent('ArrowLeft'))
    expect(onToggleExpand).toHaveBeenCalledTimes(2)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('leaves editing and prevented pointer activation untouched', () => {
    const { render, onSelect, onToggleExpand } = branchFixture()
    render({ editing: true }).onClick(rowEvent())
    render({ editing: true }).onKeyDown(rowEvent())
    render().onClick(rowEvent('Enter', false, true))
    expect(onSelect).not.toHaveBeenCalled()
    expect(onToggleExpand).not.toHaveBeenCalled()
  })
})
