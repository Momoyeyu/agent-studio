import { FileCode2 } from 'lucide-react'
import { memo } from 'react'
import { cn } from '@/ui'
import type { DiffFileStatus, NodeDiffFileSummary } from '../../../../shared/diff-types.ts'

const STATUS_META: Record<DiffFileStatus, { label: string; className: string }> = {
  modified: { label: 'M', className: 'text-warning' },
  added: { label: 'A', className: 'text-success' },
  untracked: { label: 'U', className: 'text-success' },
  deleted: { label: 'D', className: 'text-danger' },
  renamed: { label: 'R', className: 'text-accent' },
  conflicted: { label: 'C', className: 'text-danger' },
}

const splitPath = (fullPath: string) => {
  const normalized = fullPath.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  if (slash < 0) return { dir: '', base: normalized }
  return { dir: normalized.slice(0, slash + 1), base: normalized.slice(slash + 1) }
}

interface DiffFileListProps {
  files: NodeDiffFileSummary[]
  selectedPath: string | null
  commentCountByPath: ReadonlyMap<string, number>
  onSelect: (path: string) => void
}

export const DiffFileList = memo(function DiffFileList({
  files,
  selectedPath,
  commentCountByPath,
  onSelect,
}: DiffFileListProps) {
  return (
    <div className="as-scroll h-full overflow-y-auto p-1.5">
      <div className="mb-1.5 px-2 py-1 text-[11px] font-medium tracking-wide text-faint uppercase">
        变更文件（{files.length}）
      </div>
      <div className="space-y-0.5">
        {files.map((file) => {
          const meta = STATUS_META[file.status] ?? STATUS_META.modified
          const { dir, base } = splitPath(file.path)
          const selected = file.path === selectedPath
          const comments = commentCountByPath.get(file.path) ?? 0
          return (
            <button
              key={file.path}
              type="button"
              onClick={() => onSelect(file.path)}
              title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}
              className={cn(
                'flex w-full items-center gap-1.5 rounded-[var(--as-radius-xs)] px-2 py-1.5 text-left text-[12px] transition-colors',
                selected ? 'bg-selected text-ink' : 'text-muted hover:bg-fill-1 hover:text-ink'
              )}
            >
              <span
                className={cn('w-3 shrink-0 font-mono text-[11px] font-semibold', meta.className)}
              >
                {meta.label}
              </span>
              <FileCode2 size={13} aria-hidden="true" className="shrink-0 text-faint" />
              <span className="min-w-0 flex-1 truncate">
                {dir && <span className="text-faint">{dir}</span>}
                <span className={cn(selected && 'font-medium')}>{base}</span>
              </span>
              {comments > 0 && (
                <span className="shrink-0 rounded-full bg-accent-soft px-1.5 text-[10.5px] text-accent">
                  {comments}
                </span>
              )}
              <span className="shrink-0 font-mono text-[10.5px] whitespace-nowrap">
                <span className="text-success">+{file.added}</span>{' '}
                <span className="text-danger">-{file.deleted}</span>
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
})
