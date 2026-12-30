export const TEXT_NODE = 3
export const ELEMENT_NODE = 1

export class FakeText {
  readonly nodeType = TEXT_NODE
  readonly ownerDocument: FakeDocument
  parentNode: FakeElement | null = null
  readonly childNodes: FakeNode[] = []
  data: string

  constructor(doc: FakeDocument, data: string) {
    this.ownerDocument = doc
    this.data = data
  }

  get isConnected(): boolean {
    return isUnderRoot(this, this.ownerDocument.root)
  }

  get previousSibling(): FakeNode | null {
    return siblingOf(this, -1)
  }

  get nextSibling(): FakeNode | null {
    return siblingOf(this, 1)
  }

  get firstChild(): FakeNode | null {
    return null
  }

  appendData(text: string): void {
    this.data += text
  }

  get textContent(): string {
    return this.data
  }

  set textContent(value: string) {
    this.data = value
  }

  contains(other: FakeNode | null): boolean {
    return other === this
  }

  remove(): void {
    detach(this)
  }
}

export class FakeElement {
  readonly nodeType = ELEMENT_NODE
  readonly ownerDocument: FakeDocument
  readonly tagName: string
  parentNode: FakeElement | null = null
  childNodes: FakeNode[] = []
  className = ''
  contentEditable = 'inherit'
  focusCalls = 0
  private readonly attrs = new Map<string, string>()

  constructor(doc: FakeDocument, tagName: string, attrs: Record<string, string> = {}) {
    this.ownerDocument = doc
    this.tagName = tagName.toUpperCase()
    for (const [name, value] of Object.entries(attrs)) this.attrs.set(name, value)
  }

  get isConnected(): boolean {
    return isUnderRoot(this, this.ownerDocument.root)
  }

  get previousSibling(): FakeNode | null {
    return siblingOf(this, -1)
  }

  get nextSibling(): FakeNode | null {
    return siblingOf(this, 1)
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value) this.appendChild(this.ownerDocument.createTextNode(value))
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
  }

  contains(other: FakeNode | null): boolean {
    return isUnderRoot(other, this)
  }

  appendChild<T extends FakeNode>(child: T): T {
    return this.insertBefore(child, null)
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (child instanceof FakeFragment) {
      for (const grandchild of [...child.childNodes]) this.insertBefore(grandchild, ref)
      return child
    }
    child.remove()
    const index = ref ? this.childNodes.indexOf(ref) : -1
    if (ref && index < 0) throw new Error('insertBefore ref is not a child')
    if (index < 0) this.childNodes.push(child)
    else this.childNodes.splice(index, 0, child)
    child.parentNode = this
    return child
  }

  remove(): void {
    detach(this)
  }

  replaceChildren(...nodes: FakeNode[]): void {
    for (const child of [...this.childNodes]) child.remove()
    for (const node of nodes) this.appendChild(node)
  }

  focus(): void {
    this.focusCalls += 1
  }

  descendants(): FakeElement[] {
    const out: FakeElement[] = []
    for (const child of this.childNodes) {
      if (!(child instanceof FakeElement)) continue
      out.push(child, ...child.descendants())
    }
    return out
  }

  /** Supports the composer selectors only: comma-separated `[attr]` presence checks. */
  querySelectorAll(selector: string): FakeElement[] {
    const names = selector
      .split(',')
      .map((part) => /^\s*\[([^\]]+)\]\s*$/.exec(part)?.[1])
      .filter((name): name is string => Boolean(name))
    return this.descendants().filter((el) => names.some((name) => el.hasAttribute(name)))
  }
}

export type FakeNode = FakeText | FakeElement

export class FakeFragment extends FakeElement {
  constructor(doc: FakeDocument) {
    super(doc, '#fragment')
  }
}

const isUnderRoot = (node: FakeNode | null, root: FakeNode): boolean => {
  let current: FakeNode | null = node
  while (current) {
    if (current === root) return true
    current = current.parentNode
  }
  return false
}

const siblingOf = (node: FakeNode, step: -1 | 1): FakeNode | null => {
  const siblings = node.parentNode?.childNodes
  if (!siblings) return null
  const index = siblings.indexOf(node)
  if (index < 0) return null
  return siblings[index + step] ?? null
}

const detach = (node: FakeNode): void => {
  const parent = node.parentNode
  if (!parent) return
  const index = parent.childNodes.indexOf(node)
  if (index >= 0) parent.childNodes.splice(index, 1)
  node.parentNode = null
}

export class FakeRange {
  startContainer: FakeNode
  startOffset: number
  endContainer: FakeNode
  endOffset: number

  constructor(container: FakeNode, offset: number) {
    this.startContainer = container
    this.startOffset = offset
    this.endContainer = container
    this.endOffset = offset
  }

  get collapsed(): boolean {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset
  }

  get commonAncestorContainer(): FakeNode {
    return this.startContainer
  }

  setStart(node: FakeNode, offset: number): void {
    this.startContainer = node
    this.startOffset = offset
  }

  setEnd(node: FakeNode, offset: number): void {
    this.endContainer = node
    this.endOffset = offset
  }

  collapse(toStart: boolean): void {
    if (toStart) {
      this.endContainer = this.startContainer
      this.endOffset = this.startOffset
      return
    }
    this.startContainer = this.endContainer
    this.startOffset = this.endOffset
  }

  selectNodeContents(node: FakeNode): void {
    this.startContainer = node
    this.endContainer = node
    this.startOffset = 0
    this.endOffset = node.childNodes.length
  }

  deleteContents(): void {
    if (!this.collapsed) throw new Error('FakeRange.deleteContents supports collapsed ranges only')
  }

  cloneRange(): FakeRange {
    const copy = new FakeRange(this.startContainer, this.startOffset)
    copy.endContainer = this.endContainer
    copy.endOffset = this.endOffset
    return copy
  }

  /** Collapsed insert: splits a text container like the DOM, or splices into an element. */
  insertNode(node: FakeNode): void {
    if (!this.collapsed) throw new Error('FakeRange.insertNode expects a collapsed range')
    const container = this.startContainer
    if (container instanceof FakeText) {
      const parent = container.parentNode
      if (!parent) throw new Error('detached text container')
      const tail = container.ownerDocument.createTextNode(container.data.slice(this.startOffset))
      container.data = container.data.slice(0, this.startOffset)
      parent.insertBefore(tail, container.nextSibling)
      parent.insertBefore(node, tail)
      return
    }
    container.insertBefore(node, container.childNodes[this.startOffset] ?? null)
  }
}

export class FakeSelection {
  private range: FakeRange | null = null

  get rangeCount(): number {
    return this.range ? 1 : 0
  }

  getRangeAt(index: number): FakeRange {
    if (index !== 0 || !this.range) throw new Error('FakeSelection has no range')
    return this.range
  }

  removeAllRanges(): void {
    this.range = null
  }

  addRange(range: FakeRange): void {
    this.range = range
  }

  get anchorNode(): FakeNode | null {
    return this.range?.startContainer ?? null
  }

  get anchorOffset(): number {
    return this.range?.startOffset ?? 0
  }

  get focusNode(): FakeNode | null {
    return this.range?.endContainer ?? null
  }

  get focusOffset(): number {
    return this.range?.endOffset ?? 0
  }

  get isCollapsed(): boolean {
    return this.range ? this.range.collapsed : true
  }
}

export class FakeDocument {
  readonly root: FakeElement
  readonly selection = new FakeSelection()

  constructor() {
    this.root = new FakeElement(this, 'body')
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(this, tagName)
  }

  createTextNode(data: string): FakeText {
    return new FakeText(this, data)
  }

  createDocumentFragment(): FakeFragment {
    return new FakeFragment(this)
  }

  createRange(): FakeRange {
    return new FakeRange(this.root, 0)
  }

  getSelection(): FakeSelection {
    return this.selection
  }

  createTreeWalker(root: FakeNode): { nextNode: () => FakeNode | null } {
    const queue: FakeNode[] = []
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeText) queue.push(child)
        else walk(child)
      }
    }
    walk(root)
    return { nextNode: () => queue.shift() ?? null }
  }
}

export const createFakeComposer = () => {
  const doc = new FakeDocument()
  const host = doc.createElement('div')
  doc.root.appendChild(host)
  return { doc, host, asHost: host as unknown as HTMLElement }
}

/** Installs the `Node` / `NodeFilter` / `HTMLElement` globals the composer DOM helpers read. */
export const fakeDomGlobals = () => {
  class StubNode {}
  Object.assign(StubNode, { TEXT_NODE, ELEMENT_NODE })
  return { Node: StubNode, NodeFilter: { SHOW_TEXT: 4 }, HTMLElement: FakeElement }
}
