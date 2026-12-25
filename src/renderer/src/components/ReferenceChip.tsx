import { Bot, FileText, Folder, Image as ImageIcon } from 'lucide-react'
import { cn, StatusDot, Tooltip } from '@/ui'
import {
  REFERENCE_CHIP_CLASS,
  REFERENCE_CHIP_INVALID_CLASS,
  type ReferenceDisplay,
  resolveReferenceDisplay,
} from '../reference-display.ts'
import {
  type ReferenceKind,
  type ReferenceTarget,
  referenceDataAttributes,
} from '../reference-tokens.ts'
import { formatReportTimestamp } from '../reports-types.ts'
import {
  type NodeDirectoryEntry,
  nodePresenceOf,
  useNodeDirectoryEntry,
} from '../store-node-directory.ts'
import { formatCompactNodeStatusLabel, resolveNodeDotStatus } from '../workspace-badges.ts'
import { useClipboardImagePreview } from './chat/use-clipboard-preview.ts'

const REFERENCE_ICONS = {
  image: ImageIcon,
  node: Bot,
  file: FileText,
  folder: Folder,
} as const

export const ReferenceIcon = ({
  kind,
  size,
  className,
}: {
  kind: ReferenceKind
  size: number
  className?: string
}) => {
  const Icon = REFERENCE_ICONS[kind]
  return <Icon size={size} strokeWidth={1.75} aria-hidden="true" className={className} />
}

const NodePresenceStatus = ({ entry }: { entry: NodeDirectoryEntry }) => {
  const presence = nodePresenceOf(entry)
  return (
    <>
      <StatusDot status={resolveNodeDotStatus(presence)} size="sm" />
      <span>{formatCompactNodeStatusLabel(presence)}</span>
    </>
  )
}

const NodePreview = ({
  label,
  entry,
  missing,
}: {
  label: string
  entry: NodeDirectoryEntry | undefined
  missing: boolean
}) => (
  <div className="space-y-1">
    <div className="flex items-center gap-1.5 font-medium">
      <ReferenceIcon kind="node" size={13} className="shrink-0" />
      <span className="truncate">{label}</span>
    </div>
    {entry ? (
      <div className="flex items-center gap-1.5 text-[11.5px] opacity-80">
        <NodePresenceStatus entry={entry} />
        {entry.lastActiveAt !== null && (
          <>
            <span aria-hidden="true">·</span>
            <span>活跃于 {formatReportTimestamp(entry.lastActiveAt).relative}</span>
          </>
        )}
      </div>
    ) : (
      missing && <div className="text-[11.5px] text-danger">该节点已不存在</div>
    )}
  </div>
)

const ImagePreview = ({ label, filePath }: { label: string; filePath: string | null }) => {
  const dataUrl = useClipboardImagePreview(filePath ?? '')
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5 font-medium">
        <ReferenceIcon kind="image" size={13} className="shrink-0" />
        <span>{label}</span>
      </div>
      {dataUrl ? (
        <img
          src={dataUrl}
          alt={label}
          className="max-h-40 max-w-[240px] rounded-[var(--as-radius-xs)] object-contain"
        />
      ) : (
        <div className="text-[11.5px] opacity-80">预览不可用</div>
      )}
    </div>
  )
}

export const ReferencePreview = ({
  target,
  display,
  entry,
  imagePath,
}: {
  target: ReferenceTarget
  display: ReferenceDisplay
  entry?: NodeDirectoryEntry
  imagePath?: string | null
}) => {
  if (target.kind === 'node') {
    return <NodePreview label={display.label} entry={entry} missing={display.missing} />
  }
  if (target.kind === 'file' || target.kind === 'folder') {
    const path = target.kind === 'folder' ? `${target.path}/` : target.path
    return (
      <div className="flex items-start gap-1.5">
        <ReferenceIcon kind={target.kind} size={13} className="mt-[2px] shrink-0" />
        <span className="font-mono text-[11.5px] break-all">{path}</span>
      </div>
    )
  }
  return <ImagePreview label={display.label} filePath={imagePath ?? target.attachmentId} />
}

/**
 * Inline reference chip for rendered Markdown (sent bubbles, reports). Plain `inline` box keeps the
 * label on the paragraph baseline while the icon optically centers against CJK and Latin text.
 */
export const ReferenceChip = ({
  target,
  imageCount,
  imagePath,
  className,
}: {
  target: ReferenceTarget
  imageCount?: number
  imagePath?: string | null
  className?: string
}) => {
  const nodeId = target.kind === 'node' ? target.nodeId : ''
  const { entry, hydrated } = useNodeDirectoryEntry(nodeId)
  const display = resolveReferenceDisplay(target, entry, hydrated, imageCount)
  return (
    <Tooltip
      content={
        <ReferencePreview target={target} display={display} entry={entry} imagePath={imagePath} />
      }
      className={target.kind === 'image' ? 'max-w-[280px]' : undefined}
    >
      <span
        {...referenceDataAttributes(target)}
        data-ref-kind={target.kind}
        data-ref-missing={display.missing ? 'true' : undefined}
        data-image-ref={target.kind === 'image' ? String(target.index) : undefined}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: focusable so keyboard users can open the reference preview
        tabIndex={0}
        className={cn(
          display.missing ? REFERENCE_CHIP_INVALID_CLASS : REFERENCE_CHIP_CLASS,
          'outline-none focus-visible:ring-1 focus-visible:ring-accent/50',
          className
        )}
      >
        <ReferenceIcon
          kind={target.kind}
          size={12.5}
          className="mr-[3px] inline-block align-[-0.15em]"
        />
        {display.label}
      </span>
    </Tooltip>
  )
}
