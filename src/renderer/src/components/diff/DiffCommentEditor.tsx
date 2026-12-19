import { Check, MessageSquarePlus, Trash2 } from 'lucide-react'
import { Button, IconButton, Textarea } from '@/ui'
import type { DiffCommentDraft } from '../../../../shared/diff-types.ts'
import { useImeCompositionGuard } from '../use-ime-composition-guard.ts'
import { formatLineRange, type PendingCommentEditor } from './diff-comments.ts'

export const CommentCard = ({
  draft,
  onUpdate,
  onRemove,
}: {
  draft: DiffCommentDraft
  onUpdate: (patch: Partial<DiffCommentDraft>) => void
  onRemove: () => void
}) => (
  <div className="my-1.5 rounded-[var(--as-radius-sm)] border border-accent/40 bg-panel p-2.5 font-sans">
    <div className="mb-1.5 flex items-center justify-between gap-2 text-[11.5px]">
      <span className="flex items-center gap-1.5 font-medium text-accent select-text">
        <MessageSquarePlus size={12} aria-hidden="true" />
        {draft.side === 'left'
          ? `删除行 ${formatLineRange(draft.start_line, draft.end_line)}`
          : `行 ${formatLineRange(draft.start_line, draft.end_line)}`}
        {draft.stale && <span className="text-warning">· 行号可能已漂移</span>}
      </span>
      <div className="flex items-center gap-1">
        {draft.stale && (
          <button
            type="button"
            onClick={() => onUpdate({ stale: false })}
            className="flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[11px] text-muted hover:bg-fill-2 hover:text-ink"
          >
            <Check size={11} /> 已核对
          </button>
        )}
        <IconButton size="xs" tooltip="删除批注" aria-label="删除批注" onClick={onRemove}>
          <Trash2 />
        </IconButton>
      </div>
    </div>
    <Textarea
      rows={2}
      value={draft.body}
      placeholder="写下审阅意见…"
      onChange={(e) => onUpdate({ body: e.target.value })}
      className="min-h-[52px] text-[12.5px]"
    />
  </div>
)

export const NewCommentEditor = ({
  editor,
  onChangeBody,
  onSave,
  onCancel,
}: {
  editor: PendingCommentEditor
  onChangeBody: (body: string) => void
  onSave: () => void
  onCancel: () => void
}) => {
  const ime = useImeCompositionGuard()
  return (
    <div
      data-diff-comment-editor=""
      className="my-1.5 rounded-[var(--as-radius-sm)] border border-accent bg-panel p-2.5 font-sans shadow-popover"
    >
      <div className="mb-1.5 text-[11.5px] font-medium text-accent select-text">
        批注{editor.side === 'left' ? '删除行' : '行'}{' '}
        {formatLineRange(editor.startLine, editor.endLine)}
      </div>
      <Textarea
        rows={2}
        autoFocus
        value={editor.body}
        placeholder="写下审阅意见（Enter 换行，⌘/Ctrl+Enter 保存）…"
        onChange={(e) => onChangeBody(e.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onKeyDown={(e) => {
          if (ime.isImeKey(e.nativeEvent)) return
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            onSave()
          }
          if (e.key === 'Escape') onCancel()
        }}
        className="min-h-[56px] text-[12.5px]"
      />
      <div className="mt-2 flex justify-end gap-1.5">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          取消
        </Button>
        <Button size="sm" onClick={onSave}>
          保存批注
        </Button>
      </div>
    </div>
  )
}
