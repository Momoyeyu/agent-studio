interface ElementLike {
  tagName?: string
  parentElement?: ElementLike | null
  getAttribute?: (name: string) => string | null
}

export interface TreeRenameCheckOptions {
  target: unknown
  currentTarget: unknown
  isEditing?: boolean
  isDragging?: boolean
  lastExcludedPressAt?: number | null
  now?: number
}

export const RECENT_EXCLUDED_PRESS_WINDOW_MS = 600

const INTERACTIVE_TAGS = new Set(['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION'])

const asElementLike = (value: unknown): ElementLike | null =>
  typeof value === 'object' && value !== null ? (value as ElementLike) : null

const isExcludedElement = (el: ElementLike): boolean => {
  const tag = el.tagName?.toUpperCase()
  if (tag && INTERACTIVE_TAGS.has(tag)) return true
  if (typeof el.getAttribute !== 'function') return false
  if (el.getAttribute('data-no-rename') != null) return true
  if (el.getAttribute('role') === 'button') return true
  if (tag === 'A' && el.getAttribute('href') != null) return true
  const editable = el.getAttribute('contenteditable')
  return editable === '' || editable === 'true'
}

// Walks up only as far as the row (`boundary`) so controls outside the row never affect the result.
export const isTreeRenameTarget = (target: unknown, boundary?: unknown): boolean => {
  let node = asElementLike(target)
  if (!node) return false
  const stopAt = asElementLike(boundary)
  while (node) {
    if (isExcludedElement(node)) return false
    if (stopAt && node === stopAt) return true
    node = node.parentElement ?? null
  }
  return !stopAt
}

export const shouldStartTreeRename = ({
  target,
  currentTarget,
  isEditing = false,
  isDragging = false,
  lastExcludedPressAt = null,
  now = Date.now(),
}: TreeRenameCheckOptions): boolean => {
  if (isEditing || isDragging) return false
  if (!isTreeRenameTarget(target, currentTarget)) return false
  if (
    lastExcludedPressAt !== null &&
    now >= lastExcludedPressAt &&
    now - lastExcludedPressAt < RECENT_EXCLUDED_PRESS_WINDOW_MS
  ) {
    return false
  }
  return true
}

export const resolveRenameCommit = (currentName: string, draft: string): string | null => {
  const next = draft.trim()
  if (!next || next === currentName) return null
  return next
}
