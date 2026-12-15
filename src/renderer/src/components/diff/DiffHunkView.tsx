import { Plus } from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import { cn } from '@/ui'
import type { DiffCommentDraft, DiffCommentSide } from '../../../../shared/diff-types.ts'
import { CommentCard, NewCommentEditor } from './DiffCommentEditor.tsx'
import {
  type DiffHunk,
  type DiffLine,
  type DiffSelectionRange,
  diffLinePrefix,
  lineNumberForSide,
  type PendingCommentEditor,
} from './diff-comments.ts'

export interface CommentCallbacks {
  onUpdate: (id: string, patch: Partial<DiffCommentDraft>) => void
  onRemove: (id: string) => void
}

const lineRowClasses = (kind: DiffLine['kind'], selected: boolean): string => {
  if (selected) return 'bg-accent/15'
  if (kind === 'add') return 'bg-success/10'
  if (kind === 'del') return 'bg-danger/10'
  return ''
}

const isLineInRange = (
  selection: DiffSelectionRange | null,
  hunkIndex: number,
  side: DiffCommentSide,
  num: number | null
): boolean => {
  if (!selection || num === null) return false
  if (selection.hunkIndex !== hunkIndex || selection.side !== side) return false
  return (
    num >= Math.min(selection.startLine, selection.endLine) &&
    num <= Math.max(selection.startLine, selection.endLine)
  )
}

export const LineCommentExtras = ({
  comments,
  editor,
  onEditorChange,
  onSaveEditor,
  callbacks,
}: {
  comments: DiffCommentDraft[]
  editor: PendingCommentEditor | null
  onEditorChange: (editor: PendingCommentEditor | null) => void
  onSaveEditor: () => void
  callbacks: CommentCallbacks
}) => (
  <>
    {comments.map((draft) => (
      <CommentCard
        key={draft.id}
        draft={draft}
        onUpdate={(p) => callbacks.onUpdate(draft.id, p)}
        onRemove={() => callbacks.onRemove(draft.id)}
      />
    ))}
    {editor && (
      <NewCommentEditor
        editor={editor}
        onChangeBody={(body) => onEditorChange({ ...editor, body })}
        onSave={onSaveEditor}
        onCancel={() => onEditorChange(null)}
      />
    )}
  </>
)

const DiffLineRow = ({
  line,
  readOnly,
  selected,
  onSelectStart,
  onSelectEnter,
  onOpenEditor,
  extras,
}: {
  line: DiffLine
  readOnly: boolean
  selected: boolean
  onSelectStart: () => void
  onSelectEnter: () => void
  onOpenEditor: () => void
  extras: ReactNode
}) => {
  const side: DiffCommentSide = line.kind === 'del' ? 'left' : 'right'
  const num = lineNumberForSide(line, side)
  const text = line.kind === 'meta' ? line.content : `${diffLinePrefix(line.kind)}${line.content}`
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: read-only diff rows support drag-range selection
    <div
      onMouseDown={onSelectStart}
      onMouseEnter={onSelectEnter}
      className={cn('group', lineRowClasses(line.kind, selected))}
    >
      <div className="flex items-start">
        <span className="w-10 shrink-0 px-1.5 text-right text-[11px] text-faint select-none">
          {line.oldLine ?? ''}
        </span>
        <span className="w-10 shrink-0 px-1.5 text-right text-[11px] text-faint select-none">
          {line.newLine ?? ''}
        </span>
        <span className="flex w-6 shrink-0 justify-center">
          {!readOnly && num !== null && (
            <button
              type="button"
              aria-label={`批注第 ${num} 行`}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={onOpenEditor}
              className={cn(
                'rounded-[3px] p-0.5 text-muted hover:bg-accent hover:text-accent-ink',
                selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
              )}
            >
              <Plus size={12} />
            </button>
          )}
        </span>
        <span
          className={cn(
            'min-w-0 flex-1 pr-3 break-all whitespace-pre-wrap select-text',
            line.kind === 'add' && 'text-success',
            line.kind === 'del' && 'text-danger',
            line.kind === 'meta' && 'text-faint italic'
          )}
        >
          {text}
        </span>
      </div>
      <div className="pr-3 pl-24">{extras}</div>
    </div>
  )
}

const useHunkLineHandlers = (
  hunkIndex: number,
  readOnly: boolean,
  draggingRef: RefObject<DiffSelectionRange | null>,
  onSelectionChange: (range: DiffSelectionRange | null) => void,
  onEditorChange: (editor: PendingCommentEditor | null) => void
) => ({
  startSelection: (line: DiffLine, side: DiffCommentSide, num: number | null) => {
    if (readOnly || num === null || line.kind === 'meta') return
    const next = { hunkIndex, side, startLine: num, endLine: num }
    draggingRef.current = next
    onSelectionChange(next)
  },
  enterLine: (side: DiffCommentSide, num: number | null) => {
    const drag = draggingRef.current
    if (!drag || num === null || drag.hunkIndex !== hunkIndex || drag.side !== side) return
    draggingRef.current = { ...drag, endLine: num }
    onSelectionChange(draggingRef.current)
  },
  openEditor: (side: DiffCommentSide, num: number | null) => {
    if (num === null) return
    onEditorChange({ key: `new-${num}`, hunkIndex, side, startLine: num, endLine: num, body: '' })
  },
})

interface DiffHunkBlockProps {
  hunk: DiffHunk
  hunkIndex: number
  selection: DiffSelectionRange | null
  editor: PendingCommentEditor | null
  comments: DiffCommentDraft[]
  anchoredIds: Set<string>
  readOnly: boolean
  draggingRef: RefObject<DiffSelectionRange | null>
  onSelectionChange: (range: DiffSelectionRange | null) => void
  onEditorChange: (editor: PendingCommentEditor | null) => void
  onSaveEditor: () => void
  callbacks: CommentCallbacks
}

export const DiffHunkBlock = ({
  hunk,
  hunkIndex,
  selection,
  editor,
  comments,
  anchoredIds,
  readOnly,
  draggingRef,
  onSelectionChange,
  onEditorChange,
  onSaveEditor,
  callbacks,
}: DiffHunkBlockProps) => {
  const handlers = useHunkLineHandlers(
    hunkIndex,
    readOnly,
    draggingRef,
    onSelectionChange,
    onEditorChange
  )
  return (
    <div className="mb-3 overflow-hidden rounded-[var(--as-radius-xs)] border border-line/70">
      <div className="bg-fill-1 px-3 py-1 text-[11px] text-faint select-none">{hunk.header}</div>
      {hunk.lines.map((line, lineIndex) => {
        const side: DiffCommentSide = line.kind === 'del' ? 'left' : 'right'
        const num = lineNumberForSide(line, side)
        const rangeComments = comments.filter((c) => {
          if (c.side !== side || num === null) return false
          if (c.start_line <= num && num <= c.end_line) anchoredIds.add(c.id)
          return c.end_line === num && c.start_line <= num
        })
        const editorHere =
          editor && editor.hunkIndex === hunkIndex && editor.side === side && editor.endLine === num
        return (
          <DiffLineRow
            // biome-ignore lint/suspicious/noArrayIndexKey: static parsed diff lines never reorder within a patch render
            key={`${hunkIndex}:${lineIndex}`}
            line={line}
            readOnly={readOnly}
            selected={isLineInRange(selection, hunkIndex, side, num)}
            onSelectStart={() => handlers.startSelection(line, side, num)}
            onSelectEnter={() => handlers.enterLine(side, num)}
            onOpenEditor={() => handlers.openEditor(side, num)}
            extras={
              <LineCommentExtras
                comments={rangeComments}
                editor={editorHere ? editor : null}
                onEditorChange={onEditorChange}
                onSaveEditor={onSaveEditor}
                callbacks={callbacks}
              />
            }
          />
        )
      })}
    </div>
  )
}
