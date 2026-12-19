import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../src')
const RENDERER_SRC = join(SRC_ROOT, 'renderer/src')
const UI_INDEX = join(SRC_ROOT, 'ui/index.ts')
const HEADER_ENTRY = join(RENDERER_SRC, 'components/AppHeader.tsx')

const OVERLAY_ROLES = new Set(['dialog', 'alertdialog', 'menu', 'listbox'])
const NATIVE_CLICKABLE_TAGS = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'label',
  'summary',
])

const listTsxFiles = (dir: string): string[] => {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...listTsxFiles(full))
    else if (entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx')) files.push(full)
  }
  return files
}

const parseTsx = (fileName: string, text: string) =>
  ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

const collectLocalConsts = (source: ts.SourceFile, match: (text: string) => boolean) => {
  const consts = new Map<string, string>()
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const text = node.initializer.getText(source)
      if (match(text)) consts.set(node.name.text, text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return consts
}

const getJsxAttr = (
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  source: ts.SourceFile,
  name: string
): ts.JsxAttribute | undefined =>
  opening.attributes.properties.find(
    (prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && prop.name.getText(source) === name
  )

const hasDragExemption = (
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  source: ts.SourceFile
): boolean => {
  const attr = getJsxAttr(opening, source, 'data-tauri-drag-region')
  return Boolean(
    attr?.initializer && ts.isStringLiteral(attr.initializer) && attr.initializer.text === 'false'
  )
}

const collectIdentifiers = (node: ts.Node, out: Set<string>) => {
  if (ts.isIdentifier(node)) out.add(node.text)
  ts.forEachChild(node, (child) => collectIdentifiers(child, out))
}

const collectStringTexts = (node: ts.Node, out: string[]) => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text)
  else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
    out.push(node.text)
  }
  ts.forEachChild(node, (child) => collectStringTexts(child, out))
}

const resolveClassText = (
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  source: ts.SourceFile,
  localConsts: ReadonlyMap<string, string>
): string => {
  const attr = getJsxAttr(opening, source, 'className')
  if (!attr?.initializer) return ''
  const parts: string[] = []
  collectStringTexts(attr.initializer, parts)
  const ids = new Set<string>()
  collectIdentifiers(attr.initializer, ids)
  for (const id of ids) {
    const init = localConsts.get(id)
    if (init) parts.push(init)
  }
  return parts.join(' ')
}

// Tauri `drag.js` only auto-exempts clickable elements under `data-tauri-drag-region="deep"`;
// non-clickable `.titlebar-no-drag` containers/spans need an explicit `data-tauri-drag-region="false"`.
const findMissingDragExemptions = (fileName: string, text: string): string[] => {
  const source = parseTsx(fileName, text)
  const noDragConsts = new Set(
    collectLocalConsts(source, (t) => t.includes('titlebar-no-drag')).keys()
  )
  const violations: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const className = getJsxAttr(node, source, 'className')
      const ids = new Set<string>()
      if (className?.initializer) collectIdentifiers(className.initializer, ids)
      const hasNoDrag =
        Boolean(className?.getText(source).includes('titlebar-no-drag')) ||
        [...ids].some((id) => noDragConsts.has(id))
      if (hasNoDrag && !hasDragExemption(node, source)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
        violations.push(`${fileName}:${line + 1} <${node.tagName.getText(source)}>`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return violations
}

interface ImportBinding {
  specifier: string
  importedName: string
}

interface ComponentEdge extends ImportBinding {
  protectedByCaller: boolean
}

const collectImports = (source: ts.SourceFile): Map<string, ImportBinding> => {
  const imports = new Map<string, ImportBinding>()
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause || stmt.importClause.isTypeOnly)
      continue
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const specifier = stmt.moduleSpecifier.text
    const bindings = stmt.importClause.namedBindings
    if (stmt.importClause.name) {
      imports.set(stmt.importClause.name.text, { specifier, importedName: 'default' })
    }
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue
        imports.set(el.name.text, { specifier, importedName: (el.propertyName ?? el.name).text })
      }
    }
  }
  return imports
}

const overlayReason = (
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  source: ts.SourceFile,
  localConsts: ReadonlyMap<string, string>
): string | null => {
  const role = getJsxAttr(opening, source, 'role')
  if (role?.initializer) {
    const texts: string[] = []
    collectStringTexts(role.initializer, texts)
    const matched = texts.find((t) => OVERLAY_ROLES.has(t.toLowerCase()))
    if (matched) return `role="${matched}"`
  }
  const cls = resolveClassText(opening, source, localConsts)
  const tokens = new Set(cls.split(/[\s'"`]+/))
  const isFixed = tokens.has('fixed')
  const hasZIndex = [...tokens].some((token) => /^z-(?:\d+|\[[^\]]+\])$/.test(token))
  return isFixed && hasZIndex ? 'fixed z-panel' : null
}

const isPortalTag = (tag: string, imports: ReadonlyMap<string, ImportBinding>): boolean => {
  if (tag.endsWith('.Portal')) return true
  const binding = imports.get(tag)
  return tag === 'Portal' && Boolean(binding?.specifier.startsWith('@radix-ui/'))
}

// Walks one module in the header's inline render graph. Portaled subtrees (`*.Portal`,
// `createPortal(...)`) leave `<header>`'s DOM and are pruned; overlays already inside a
// `data-tauri-drag-region="false"` ancestor (same file or every caller) are exempt.
const analyzeHeaderModule = (
  fileName: string,
  text: string,
  protectedByCaller: boolean
): { violations: string[]; overlays: number; edges: ComponentEdge[] } => {
  const source = parseTsx(fileName, text)
  const imports = collectImports(source)
  const localConsts = collectLocalConsts(source, (t) => t.includes('fixed') || t.includes('z-'))
  const violations: string[] = []
  const edges: ComponentEdge[] = []
  let overlays = 0

  const visitElement = (
    opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
    children: readonly ts.JsxChild[],
    inNoDrag: boolean
  ) => {
    const tag = opening.tagName.getText(source)
    if (isPortalTag(tag, imports)) return
    // Only intrinsic elements are guaranteed to put `data-tauri-drag-region` into the DOM; a custom
    // component might drop the prop, so its subtree is not treated as exempt.
    const isIntrinsic = /^[a-z]/.test(tag)
    const exemptHere = isIntrinsic && hasDragExemption(opening, source)
    const childNoDrag = inNoDrag || exemptHere
    if (!protectedByCaller && !inNoDrag) {
      const reason = overlayReason(opening, source, localConsts)
      if (reason) {
        overlays += 1
        if (!exemptHere && !NATIVE_CLICKABLE_TAGS.has(tag)) {
          const { line } = source.getLineAndCharacterOfPosition(opening.getStart(source))
          violations.push(`${fileName}:${line + 1} <${tag}> (${reason})`)
        }
      }
    }
    const root = tag.split('.')[0] ?? tag
    const binding = imports.get(root)
    if (binding && /^[A-Z]/.test(root)) {
      edges.push({ ...binding, protectedByCaller: protectedByCaller || childNoDrag })
    }
    for (const child of children) visit(child, childNoDrag)
  }

  const visit = (node: ts.Node, inNoDrag: boolean) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = imports.get(node.expression.text)
      if (node.expression.text === 'createPortal' && callee?.specifier === 'react-dom') return
    }
    if (ts.isJsxElement(node)) {
      visitElement(node.openingElement, node.children, inNoDrag)
      return
    }
    if (ts.isJsxSelfClosingElement(node)) {
      visitElement(node, [], inNoDrag)
      return
    }
    ts.forEachChild(node, (child) => visit(child, inNoDrag))
  }
  visit(source, false)
  return { violations, overlays, edges }
}

const resolveFileCandidate = (base: string): string | null => {
  for (const candidate of [base, `${base}.tsx`, `${base}.ts`, join(base, 'index.tsx')]) {
    if (existsSync(candidate) && (candidate.endsWith('.tsx') || candidate.endsWith('.ts'))) {
      return candidate
    }
  }
  return null
}

const declaresExport = (file: string, name: string): boolean => {
  const text = readFileSync(file, 'utf8')
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`export\\s+(?:const|function|class)\\s+${escaped}\\b`).test(text)
}

const resolveImportFile = (fromFile: string, edge: ImportBinding): string | null => {
  const { specifier, importedName } = edge
  if (specifier === '@/ui') {
    const indexSource = ts.createSourceFile(
      UI_INDEX,
      readFileSync(UI_INDEX, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    for (const stmt of indexSource.statements) {
      if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier) continue
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue
      const target = resolveFileCandidate(resolve(dirname(UI_INDEX), stmt.moduleSpecifier.text))
      if (target && declaresExport(target, importedName)) return target
    }
    return null
  }
  if (specifier.startsWith('@/ui/')) {
    return resolveFileCandidate(join(SRC_ROOT, 'ui', specifier.slice('@/ui/'.length)))
  }
  if (specifier.startsWith('.')) return resolveFileCandidate(resolve(dirname(fromFile), specifier))
  return null
}

const auditHeaderInlineOverlays = () => {
  const queue: Array<{ file: string; prot: boolean }> = [{ file: HEADER_ENTRY, prot: false }]
  const visited = new Set<string>()
  const reachedUnprotected = new Set<string>()
  const violations: string[] = []
  let overlays = 0
  while (queue.length > 0) {
    const next = queue.shift()
    if (!next) break
    const key = `${next.file}|${next.prot}`
    if (visited.has(key)) continue
    visited.add(key)
    const rel = relative(SRC_ROOT, next.file)
    if (!next.prot) reachedUnprotected.add(rel)
    const result = analyzeHeaderModule(rel, readFileSync(next.file, 'utf8'), next.prot)
    violations.push(...result.violations)
    overlays += result.overlays
    for (const edge of result.edges) {
      const target = resolveImportFile(next.file, edge)
      if (target) queue.push({ file: target, prot: edge.protectedByCaller })
    }
  }
  return { violations, overlays, reachedUnprotected }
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

describe('header inline overlay Tauri drag exemption contract', () => {
  it('keeps every inline overlay reachable from AppHeader portaled or drag-exempt', () => {
    const { violations, overlays, reachedUnprotected } = auditHeaderInlineOverlays()
    for (const expected of [
      'renderer/src/components/AppHeader.tsx',
      'renderer/src/components/NodeConfigBadges.tsx',
      'renderer/src/components/ModelPickerPopover.tsx',
      'renderer/src/components/TauriWindowControls.tsx',
      'ui/Menu.tsx',
      'ui/Tooltip.tsx',
    ]) {
      expect(reachedUnprotected, expected).toContain(expected)
    }
    expect(overlays).toBeGreaterThanOrEqual(2)
    expect(violations).toEqual([])
  })

  it('flags unexempt inline dialogs and fixed z-panels while ignoring portals and non-overlays', () => {
    const sample = `
      import { createPortal } from 'react-dom'
      import * as RadixDropdownMenu from '@radix-ui/react-dropdown-menu'
      const panelCls = cn('fixed z-[80] rounded')
      export const Sample = ({ protectedByCaller }: { protectedByCaller: boolean }) => (
        <header data-tauri-drag-region="deep">
          <div role="dialog" />
          <div className={panelCls} />
          <div data-tauri-drag-region="false"><div role="menu" /></div>
          <div role="listbox" data-tauri-drag-region="false" />
          <RadixDropdownMenu.Portal><div role="menu" className="fixed z-[110]" /></RadixDropdownMenu.Portal>
          {createPortal(<div role="dialog" />, document.body)}
          <div role="radiogroup" />
          <span role="status" />
          <span className="absolute -top-1" />
          <button className="fixed z-50" />
          <Wrapper data-tauri-drag-region="false"><div role="dialog" /></Wrapper>
        </header>
      )
    `
    const unprotected = analyzeHeaderModule('sample.tsx', sample, false)
    expect(unprotected.violations).toEqual([
      'sample.tsx:7 <div> (role="dialog")',
      'sample.tsx:8 <div> (fixed z-panel)',
      'sample.tsx:17 <div> (role="dialog")',
    ])
    expect(analyzeHeaderModule('sample.tsx', sample, true).violations).toEqual([])
  })
})
