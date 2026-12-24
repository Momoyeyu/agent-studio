import { Bot, FileText, Image as ImageIcon } from 'lucide-react'
import { cn } from '@/ui'
import type { ReferenceKind } from '../reference-tokens.ts'

const REFERENCE_ICONS = {
  image: ImageIcon,
  node: Bot,
  path: FileText,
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

/**
 * Inline reference chip for rendered Markdown (sent bubbles, reports). Plain `inline` box keeps the
 * label on the paragraph baseline while the icon optically centers against CJK and Latin text.
 */
export const ReferenceChip = ({
  kind,
  label,
  imageIndex,
  className,
}: {
  kind: ReferenceKind
  label: string
  imageIndex?: number
  className?: string
}) => (
  <span
    data-ref-kind={kind}
    data-image-ref={kind === 'image' && imageIndex !== undefined ? String(imageIndex) : undefined}
    className={cn(
      'rounded-[3px] bg-accent/10 px-[3px] text-accent [box-decoration-break:clone]',
      className
    )}
  >
    <ReferenceIcon kind={kind} size={12.5} className="mr-[3px] inline-block align-[-0.15em]" />
    {label}
  </span>
)
