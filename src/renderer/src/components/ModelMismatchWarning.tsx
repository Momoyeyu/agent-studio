import { TriangleAlert } from 'lucide-react'
import { cn } from '@/ui'

export const ModelMismatchWarning = ({
  message,
  className,
}: {
  message: string | null
  className?: string
}) => {
  if (!message) return null
  return (
    <p
      role="status"
      data-model-warning="true"
      title={message}
      className={cn('flex items-center gap-1.5 text-[12px] leading-snug text-warning', className)}
    >
      <TriangleAlert size={13} strokeWidth={1.85} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 truncate">{message}</span>
    </p>
  )
}
