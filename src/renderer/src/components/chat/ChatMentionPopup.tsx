import { Fragment, useLayoutEffect, useRef } from 'react'
import { cn, StatusDot } from '@/ui'
import { fileBaseName, referenceIdentity } from '../../reference-tokens.ts'
import { scrollRowIntoView } from '../../scroll-row-into-view.ts'
import { formatCompactNodeStatusLabel, resolveNodeDotStatus } from '../../workspace-badges.ts'
import { ReferenceIcon } from '../ReferenceChip.tsx'
import type { MentionItem, MentionSection } from './mention-items.ts'
import { splitHighlightRuns } from './mention-search.ts'
import { useClipboardImagePreview } from './use-clipboard-preview.ts'

export const getMentionOptionId = (popupId: string, flatIndex: number): string =>
  `${popupId}-option-${flatIndex}`

const HighlightedText = ({
  text,
  indices,
  className,
}: {
  text: string
  indices: readonly number[]
  className?: string
}) => (
  <span className={className}>
    {splitHighlightRuns(text, indices).map((run, index) =>
      run.matched ? (
        // biome-ignore lint/suspicious/noArrayIndexKey: runs are positional slices of one string
        <span key={index} className="font-medium text-accent">
          {run.text}
        </span>
      ) : (
        // biome-ignore lint/suspicious/noArrayIndexKey: runs are positional slices of one string
        <Fragment key={index}>{run.text}</Fragment>
      )
    )}
  </span>
)

const PathRowLabel = ({ path, indices }: { path: string; indices: readonly number[] }) => {
  const base = fileBaseName(path)
  const dir = path.slice(0, path.length - base.length)
  const baseStart = dir.length
  const baseIndices = indices.filter((i) => i >= baseStart).map((i) => i - baseStart)
  const dirIndices = indices.filter((i) => i < baseStart)
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
      <HighlightedText text={base} indices={baseIndices} className="shrink-0 truncate" />
      {dir && (
        <HighlightedText
          text={dir}
          indices={dirIndices}
          className="min-w-0 truncate font-mono text-[11px] text-faint"
        />
      )}
    </span>
  )
}

const ImageThumb = ({ filePath }: { filePath: string }) => {
  const dataUrl = useClipboardImagePreview(filePath)
  if (!dataUrl) {
    return <ReferenceIcon kind="image" size={14} className="shrink-0 text-accent" />
  }
  return (
    <img
      src={dataUrl}
      alt=""
      draggable={false}
      className="h-5 w-5 shrink-0 rounded-[3px] border border-line object-cover"
    />
  )
}

const MentionRowContent = ({ item }: { item: MentionItem }) => {
  if (item.kind === 'node') {
    return (
      <>
        <ReferenceIcon kind="node" size={14} className="shrink-0 text-accent" />
        <HighlightedText text={item.name} indices={item.indices} className="min-w-0 truncate" />
        {item.isCurrent && (
          <span className="shrink-0 rounded-[3px] bg-fill-2 px-1 py-px text-[10.5px] text-muted">
            当前
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px] text-faint">
          <StatusDot status={resolveNodeDotStatus(item.presence)} size="sm" />
          {formatCompactNodeStatusLabel(item.presence)}
        </span>
      </>
    )
  }
  if (item.kind === 'file' || item.kind === 'folder') {
    return (
      <>
        <ReferenceIcon kind={item.kind} size={14} className="shrink-0 text-accent" />
        <PathRowLabel path={item.path} indices={item.indices} />
      </>
    )
  }
  return (
    <>
      <ImageThumb filePath={item.filePath} />
      <HighlightedText text={item.label} indices={item.indices} className="shrink-0" />
      <span className="min-w-0 truncate text-[11px] text-faint">{item.name}</span>
    </>
  )
}

export const ChatMentionPopup = ({
  id,
  sections,
  activeIndex,
  showFileHint,
  onActiveChange,
  onSelect,
}: {
  id: string
  sections: readonly MentionSection[]
  activeIndex: number
  showFileHint: boolean
  onActiveChange: (index: number) => void
  onSelect: (item: MentionItem) => void
}) => {
  const listRef = useRef<HTMLDivElement>(null)
  const activeOptionRef = useRef<HTMLButtonElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeIndex and sections are the change signals that move the active row
  useLayoutEffect(() => {
    const list = listRef.current
    const option = activeOptionRef.current
    if (list && option) scrollRowIntoView(list, option)
  }, [activeIndex, sections])

  let flatIndex = -1
  const isEmpty = sections.length === 0
  return (
    <div
      id={id}
      ref={listRef}
      role="listbox"
      aria-label="引用节点、文件夹、文件或图片"
      data-testid="chat-mention-popup"
      className="as-scroll absolute bottom-full left-3 z-30 mb-1.5 max-h-[min(288px,36vh)] w-[380px] max-w-[calc(100%-1.5rem)] overflow-y-auto rounded-as-md border border-line bg-elevated p-1 shadow-popover"
    >
      {sections.map((section) => (
        // biome-ignore lint/a11y/useSemanticElements: ARIA option group; <fieldset> is invalid inside role="listbox"
        <div key={section.kind} role="group" aria-label={section.title}>
          <div className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium text-faint">
            {section.title}
          </div>
          {section.items.map((item) => {
            flatIndex += 1
            const index = flatIndex
            return (
              <button
                key={referenceIdentity(item.target)}
                id={getMentionOptionId(id, index)}
                ref={index === activeIndex ? activeOptionRef : undefined}
                type="button"
                tabIndex={-1}
                role="option"
                aria-selected={index === activeIndex}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => onActiveChange(index)}
                onClick={() => onSelect(item)}
                className={cn(
                  'flex w-full cursor-default items-center gap-2 rounded-[var(--as-radius-xs)] px-2.5 py-1.5 text-left text-[12.5px]',
                  index === activeIndex ? 'bg-selected text-ink' : 'text-muted hover:text-ink'
                )}
              >
                <MentionRowContent item={item} />
              </button>
            )
          })}
        </div>
      ))}
      {isEmpty && <div className="px-2.5 py-2 text-[12px] text-faint">无匹配结果</div>}
      {showFileHint && (
        <div className="px-2.5 pt-1 pb-0.5 text-[11px] text-faint">继续输入以搜索文件夹或文件</div>
      )}
    </div>
  )
}
