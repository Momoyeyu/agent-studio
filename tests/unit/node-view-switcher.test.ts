import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  NODE_VIEW_SWITCHER_ROW_CLASS,
  renderNodeViewSwitcherRow,
} from '../../src/renderer/src/node-view-switcher-layout.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SWITCHER_TESTID = 'data-testid="view-mode-switcher"'
const DIFF_BUTTON_TITLE = '查看代码变更与批注'

const switcherElement = () =>
  createElement(
    'div',
    { 'data-testid': 'view-mode-switcher' },
    createElement('div', { role: 'radiogroup', 'aria-label': '节点视图' }, '对话', '终端')
  )

const diffButtonElement = (label: string) =>
  createElement('button', { type: 'button', title: DIFF_BUTTON_TITLE }, label)

describe('NodeViewSwitcher header layout (0.7.11 QA observation 3)', () => {
  it('renders the async diff button before view-mode-switcher in the DOM for git repositories', () => {
    const html = renderToStaticMarkup(
      renderNodeViewSwitcherRow({
        diffButton: diffButtonElement('变更'),
        switcher: switcherElement(),
      })
    )
    const diffIndex = html.indexOf(`title="${DIFF_BUTTON_TITLE}"`)
    const switcherIndex = html.indexOf(SWITCHER_TESTID)
    expect(diffIndex).toBeGreaterThanOrEqual(0)
    expect(switcherIndex).toBeGreaterThan(diffIndex)
  })

  it('keeps the switcher subtree and row wrapper identical before and after the diff summary arrives', () => {
    const switcherHtml = renderToStaticMarkup(switcherElement())
    const expectedWithoutDiff = `<div class="${NODE_VIEW_SWITCHER_ROW_CLASS}">${switcherHtml}</div>`

    const loading = renderToStaticMarkup(
      renderNodeViewSwitcherRow({ diffButton: null, switcher: switcherElement() })
    )
    const nonGit = renderToStaticMarkup(
      renderNodeViewSwitcherRow({ diffButton: null, switcher: switcherElement() })
    )
    const gitWide = renderToStaticMarkup(
      renderNodeViewSwitcherRow({
        diffButton: diffButtonElement('变更 3 +12 -3'),
        switcher: switcherElement(),
      })
    )
    const gitNarrow = renderToStaticMarkup(
      renderNodeViewSwitcherRow({
        diffButton: diffButtonElement('3'),
        switcher: switcherElement(),
      })
    )

    expect(loading).toBe(expectedWithoutDiff)
    expect(nonGit).toBe(expectedWithoutDiff)
    expect(gitWide).toBe(
      `<div class="${NODE_VIEW_SWITCHER_ROW_CLASS}">${renderToStaticMarkup(
        diffButtonElement('变更 3 +12 -3')
      )}${switcherHtml}</div>`
    )
    expect(gitNarrow.endsWith(`${switcherHtml}</div>`)).toBe(true)
  })

  it('wires NodeViewSwitcher through the left-diff layout and keeps diff button props unchanged', () => {
    const src = readFileSync(
      join(REPO_ROOT, 'src/renderer/src/components/NodeViewSwitcher.tsx'),
      'utf8'
    )
    expect(src).toContain('renderNodeViewSwitcherRow({ diffButton, switcher })')
    expect(src).toContain('summary?.is_git_repo ? (')
    expect(src).toContain(`title="${DIFF_BUTTON_TITLE}"`)
    expect(src).toContain('<span className="@max-[720px]:hidden">变更</span>')
    expect(src).toContain('toggleDiffDrawer(node.id)')
    const switcherBlock = src.slice(src.indexOf('const switcher = ('))
    expect(switcherBlock).toContain(SWITCHER_TESTID)
    expect(switcherBlock).not.toContain('summary')
  })
})
