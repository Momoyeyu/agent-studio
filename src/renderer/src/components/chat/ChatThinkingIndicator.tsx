import { Sparkles } from 'lucide-react'

export const ChatThinkingIndicator = () => (
  <div
    role="status"
    aria-live="polite"
    className="flex items-center gap-1.5 py-0.5 text-[12px] text-muted select-none"
  >
    <Sparkles
      size={13}
      aria-hidden="true"
      className="shrink-0 text-accent will-change-opacity motion-safe:animate-status-pulse"
    />
    <span>正在思考 / 生成中…</span>
  </div>
)
