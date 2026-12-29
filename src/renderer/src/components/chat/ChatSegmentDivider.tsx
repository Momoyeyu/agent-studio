import { ChevronDown, ChevronRight, Sparkles } from 'lucide-react'
import { useMemo } from 'react'
import { cn } from '@/ui'
import { api } from '../../api.ts'
import { parseMarkdown } from '../../report-markdown.ts'
import { BlockContent } from '../ReportMarkdown.tsx'
import { SESSION_KIND_ICONS } from '../session-kind-icons.ts'
import { useChatRowDisclosure } from './chat-disclosure-scope.ts'
import { type SegmentDividerData, segmentDividerTitle } from './chat-segment-divider.ts'

const SegmentNoteCard = ({ note }: { note: string }) => {
  const blocks = useMemo(() => parseMarkdown(note), [note])
  const openLink = (url: string) => void api.openExternal(url).catch(() => undefined)
  return (
    <div className="as-scroll max-h-[320px] w-full max-w-[720px] overflow-y-auto rounded-[var(--as-radius-sm)] border border-line bg-fill-1 px-3.5 py-2.5 text-[12.5px] leading-relaxed break-words text-muted select-text cursor-text">
      <div className="space-y-2">
        <BlockContent blocks={blocks} onOpenLink={openLink} />
      </div>
    </div>
  )
}

export const SegmentDivider = ({
  segment,
  disclosureKey,
}: {
  segment: SegmentDividerData
  disclosureKey?: string
}) => {
  const { open, toggle } = useChatRowDisclosure(disclosureKey)
  const note = segment.note?.trim() ? segment.note : null
  const Icon = segment.kind === 'return' ? SESSION_KIND_ICONS.return : Sparkles
  return (
    <div className="my-3 flex flex-col items-center gap-2">
      <button
        type="button"
        disabled={!note}
        aria-expanded={note ? open : undefined}
        onClick={() => note && toggle()}
        className={cn(
          'flex max-w-full items-center gap-1.5 rounded-full border border-line bg-fill-1 px-3 py-1 text-[11.5px] text-muted select-none',
          note ? 'cursor-pointer hover:text-muted' : 'cursor-default'
        )}
      >
        <Icon size={11} aria-hidden="true" data-segment-kind={segment.kind} />
        <span className="truncate">{segmentDividerTitle(segment)}</span>
        {note &&
          (open ? (
            <ChevronDown size={11} aria-hidden="true" />
          ) : (
            <ChevronRight size={11} aria-hidden="true" />
          ))}
      </button>
      {open && note && <SegmentNoteCard note={note} />}
    </div>
  )
}
