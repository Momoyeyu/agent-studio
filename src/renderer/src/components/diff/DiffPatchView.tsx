import { AlertCircle } from 'lucide-react'
import { memo, type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/ui'
import type { DiffCommentDraft, NodeDiffFilePatch } from '../../../../shared/diff-types.ts'
import { type CommentCallbacks, DiffHunkBlock, LineCommentExtras } from './DiffHunkView.tsx'
import {
  buildCommentDraft,
  type DiffHunk,
  type DiffSelectionRange,
  type PendingCommentEditor,
  parseDiffPatch,
} from './diff-comments.ts'

const DiffPatchBody = ({
  patch,
  hunks,
  comments,
  readOnly,
  selection,
  editor,
  draggingRef,
  onSelectionChange,
  onEditorChange,
  onSaveEditor,
  callbacks,
}: {
  patch: NodeDiffFilePatch
  hunks: DiffHunk[]
  comments: DiffCommentDraft[]
  readOnly: boolean
  selection: DiffSelectionRange | null
  editor: PendingCommentEditor | null
  draggingRef: RefObject<DiffSelectionRange | null>
  onSelectionChange: (range: DiffSelectionRange | null) => void
  onEditorChange: (editor: PendingCommentEditor | null) => void
  onSaveEditor: () => void
  callbacks: CommentCallbacks
}) => {
  if (patch.binary) {
    return (
      <div className="p-8 text-center text-[13px] text-muted select-text">
        二进制文件，不提供内容预览
      </div>
    )
  }
  if (patch.too_large) {
    return (
      <div className="p-8 text-center text-[13px] text-muted select-text">文件过大，仅展示摘要</div>
    )
  }
  const anchoredIds = new Set<string>()
  const blocks = hunks.map((hunk, hunkIndex) => (
    <DiffHunkBlock
      key={`${hunk.oldStart}:${hunk.newStart}:${hunk.header}`}
      hunk={hunk}
      hunkIndex={hunkIndex}
      selection={selection}
      editor={editor}
      comments={comments}
      anchoredIds={anchoredIds}
      readOnly={readOnly}
      draggingRef={draggingRef}
      onSelectionChange={onSelectionChange}
      onEditorChange={onEditorChange}
      onSaveEditor={onSaveEditor}
      callbacks={callbacks}
    />
  ))
  const orphanComments = comments.filter((c) => !anchoredIds.has(c.id))
  return (
    <div className="p-2 font-mono text-[12px] leading-relaxed">
      {orphanComments.length > 0 && (
        <div className="mb-3 rounded-[var(--as-radius-sm)] border border-warning/40 bg-warning/5 p-2 font-sans select-text">
          <div className="mb-1 flex items-center gap-1.5 text-[11.5px] text-warning">
            <AlertCircle size={12} /> 以下批注所在代码片段已变化，请核对：
          </div>
          <LineCommentExtras
            comments={orphanComments}
            editor={null}
            onEditorChange={onEditorChange}
            onSaveEditor={onSaveEditor}
            callbacks={callbacks}
          />
        </div>
      )}
      {blocks}
    </div>
  )
}

interface DiffPatchPanelProps {
  patch: NodeDiffFilePatch
  hunks: DiffHunk[]
  comments: DiffCommentDraft[]
  readOnly: boolean
  onAddComment: (draft: DiffCommentDraft) => void
  callbacks: CommentCallbacks
}

const DiffPatchPanel = ({
  patch,
  hunks,
  comments,
  readOnly,
  onAddComment,
  callbacks,
}: DiffPatchPanelProps) => {
  const [selection, setSelection] = useState<DiffSelectionRange | null>(null)
  const [editor, setEditor] = useState<PendingCommentEditor | null>(null)
  const draggingRef = useRef<DiffSelectionRange | null>(null)

  useEffect(() => {
    const onUp = () => {
      const drag = draggingRef.current
      draggingRef.current = null
      if (!drag || drag.startLine === drag.endLine) return
      setEditor({
        key: `new-${Date.now()}`,
        hunkIndex: drag.hunkIndex,
        side: drag.side,
        startLine: Math.min(drag.startLine, drag.endLine),
        endLine: Math.max(drag.startLine, drag.endLine),
        body: '',
      })
    }
    window.addEventListener('mouseup', onUp)
    return () => window.removeEventListener('mouseup', onUp)
  }, [])

  const saveEditor = () => {
    if (!editor) return
    const hunk: DiffHunk | undefined = hunks[editor.hunkIndex]
    if (!hunk) return
    const draft = buildCommentDraft({
      id: `c-${crypto.randomUUID()}`,
      path: patch.path,
      side: editor.side,
      startLine: editor.startLine,
      endLine: editor.endLine,
      hunk,
    })
    if (draft) onAddComment({ ...draft, body: editor.body })
    setEditor(null)
    setSelection(null)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-line bg-panel px-3.5 py-2">
        <div
          className="min-w-0 truncate font-mono text-[12px] text-ink select-text"
          title={patch.path}
        >
          {patch.old_path && <span className="text-faint">{patch.old_path} → </span>}
          {patch.path}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-[11px]">
          <span className="text-success">+{patch.added}</span>
          <span className="text-danger">-{patch.deleted}</span>
        </div>
      </div>
      {patch.truncated && (
        <div className="border-b border-line bg-warning/10 px-3.5 py-1.5 text-[11.5px] text-warning select-text">
          Diff 较长，已截断显示
        </div>
      )}
      <div className="as-scroll min-h-0 flex-1 overflow-auto">
        <DiffPatchBody
          patch={patch}
          hunks={hunks}
          comments={comments}
          readOnly={readOnly}
          selection={selection}
          editor={editor}
          draggingRef={draggingRef}
          onSelectionChange={setSelection}
          onEditorChange={setEditor}
          onSaveEditor={saveEditor}
          callbacks={callbacks}
        />
      </div>
    </div>
  )
}

interface DiffPatchViewProps {
  patch: NodeDiffFilePatch | null
  loading: boolean
  error: string | null
  comments: DiffCommentDraft[]
  readOnly: boolean
  onAddComment: (draft: DiffCommentDraft) => void
  onUpdateComment: (id: string, patch: Partial<DiffCommentDraft>) => void
  onRemoveComment: (id: string) => void
  onRetry: () => void
}

export const DiffPatchView = memo(function DiffPatchView({
  patch,
  loading,
  error,
  comments,
  readOnly,
  onAddComment,
  onUpdateComment,
  onRemoveComment,
  onRetry,
}: DiffPatchViewProps) {
  const hunks = useMemo(() => (patch ? parseDiffPatch(patch.patch) : []), [patch])

  if (loading && !patch) {
    return (
      <div className="flex h-full items-center justify-center text-[13px] text-faint select-text">
        正在加载 Diff…
      </div>
    )
  }
  if (error && !patch) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-muted select-text">
        <span>{error}</span>
        <Button size="sm" variant="secondary" onClick={onRetry}>
          重试
        </Button>
      </div>
    )
  }
  if (!patch) {
    return (
      <div className="flex h-full items-center justify-center text-[13px] text-faint select-text">
        选择左侧文件查看改动
      </div>
    )
  }
  return (
    <DiffPatchPanel
      patch={patch}
      hunks={hunks}
      comments={comments}
      readOnly={readOnly}
      onAddComment={onAddComment}
      callbacks={{ onUpdate: onUpdateComment, onRemove: onRemoveComment }}
    />
  )
})
