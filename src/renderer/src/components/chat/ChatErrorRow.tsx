import { ChevronDown, ChevronRight, CircleAlert } from 'lucide-react'
import { useState } from 'react'
import type { ChatErrorInfo } from '../../../../shared/chat-types.ts'

export const ChatErrorRow = ({ error }: { error: ChatErrorInfo }) => {
  const [open, setOpen] = useState(false)
  const detail = error.detail?.trim()
  const expandable = Boolean(detail && detail !== error.title)
  return (
    <div
      role="alert"
      className="rounded-[var(--as-radius-sm)] border border-danger/25 bg-danger-soft/50 px-2.5 py-1.5 text-[12.5px]"
    >
      {expandable ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex w-full min-w-0 items-center gap-2 text-left select-none"
        >
          <CircleAlert size={14} aria-hidden="true" className="shrink-0 text-danger" />
          <span className="min-w-0 flex-1 truncate font-medium text-danger">{error.title}</span>
          {open ? (
            <ChevronDown size={13} aria-hidden="true" className="shrink-0 text-danger/70" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" className="shrink-0 text-danger/70" />
          )}
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          <CircleAlert size={14} aria-hidden="true" className="shrink-0 text-danger" />
          <span className="min-w-0 flex-1 break-words font-medium text-danger">{error.title}</span>
        </div>
      )}
      {open && detail && (
        <pre className="as-scroll mt-1.5 max-h-[240px] overflow-auto border-t border-danger/15 pt-1.5 pl-[22px] font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-muted select-text cursor-text">
          {detail}
        </pre>
      )}
    </div>
  )
}
