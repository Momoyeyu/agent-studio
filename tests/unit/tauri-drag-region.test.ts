import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const RENDERER_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/renderer/src')

const listTsxFiles = (dir: string): string[] => {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...listTsxFiles(full))
    else if (entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx')) files.push(full)
  }
  return files
}

const collectNoDragClassConsts = (source: ts.SourceFile): Set<string> => {
  const names = new Set<string>()
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer?.getText(source).includes('titlebar-no-drag')
    ) {
      names.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return names
}

const referencesConst = (node: ts.Node, names: ReadonlySet<string>): boolean => {
  if (ts.isIdentifier(node) && names.has(node.text)) return true
  let found = false
  ts.forEachChild(node, (child) => {
    if (!found && referencesConst(child, names)) found = true
  })
  return found
}

// Tauri `drag.js` only auto-exempts clickable elements under `data-tauri-drag-region="deep"`;
// non-clickable `.titlebar-no-drag` containers/spans need an explicit `data-tauri-drag-region="false"`.
const findMissingDragExemptions = (fileName: string, text: string): string[] => {
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  const noDragConsts = collectNoDragClassConsts(source)
  const violations: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const className = node.attributes.properties.find(
        (prop): prop is ts.JsxAttribute =>
          ts.isJsxAttribute(prop) && prop.name.getText(source) === 'className'
      )
      const hasNoDrag =
        Boolean(className?.getText(source).includes('titlebar-no-drag')) ||
        Boolean(className?.initializer && referencesConst(className.initializer, noDragConsts))
      if (hasNoDrag) {
        const exempt = node.attributes.properties.some(
          (prop) =>
            ts.isJsxAttribute(prop) &&
            prop.name.getText(source) === 'data-tauri-drag-region' &&
            prop.initializer &&
            ts.isStringLiteral(prop.initializer) &&
            prop.initializer.text === 'false'
        )
        if (!exempt) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
          violations.push(`${fileName}:${line + 1} <${node.tagName.getText(source)}>`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return violations
}

describe('titlebar-no-drag Tauri drag exemption contract', () => {
  it('marks every JSX element using titlebar-no-drag with data-tauri-drag-region="false"', () => {
    const files = listTsxFiles(RENDERER_SRC)
    const violations: string[] = []
    let checkedElements = 0
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      if (!text.includes('titlebar-no-drag')) continue
      const rel = relative(RENDERER_SRC, file)
      const countMatches = text.match(/titlebar-no-drag/g)?.length ?? 0
      checkedElements += countMatches
      violations.push(...findMissingDragExemptions(rel, text))
    }
    expect(checkedElements).toBeGreaterThan(10)
    expect(violations).toEqual([])
  })

  it('detects a missing exemption (direct className and cn(const) indirection)', () => {
    const sample = `
      const cls = cn('titlebar-no-drag flex')
      export const Bad = () => (
        <div>
          <span className="titlebar-no-drag" />
          <div className={cls} />
          <button data-tauri-drag-region="false" className="titlebar-no-drag" />
        </div>
      )
    `
    expect(findMissingDragExemptions('sample.tsx', sample)).toEqual([
      'sample.tsx:5 <span>',
      'sample.tsx:6 <div>',
    ])
  })
})
