import {
  Bot,
  Boxes,
  Braces,
  Cpu,
  Crown,
  Gem,
  Layers,
  type LucideIcon,
  Orbit,
  Sparkles,
} from 'lucide-react'
import { useId } from 'react'
import { cn } from '@/ui'
import type { CommandPreset, NodeRole } from '../../../shared/types.ts'

const BRAND_ICONS: Record<string, LucideIcon> = {
  claude: Sparkles,
  codex: Boxes,
  gemini: Gem,
  kimi: Orbit,
  agy: Layers,
  opencode: Braces,
  qwen: Cpu,
}

export const resolvePresetBrand = (
  preset: CommandPreset | undefined,
  presets: CommandPreset[]
): string => {
  if (!preset) return 'generic'
  if (preset.base_preset_id) {
    const base = presets.find((p) => p.id === preset.base_preset_id)
    if (base) return resolvePresetBrand(base, presets)
    return preset.base_preset_id
  }
  return BRAND_ICONS[preset.id] ? preset.id : preset.command
}

export const CliIcon = ({
  presetId,
  presets,
  size = 16,
  className,
}: {
  presetId: string
  presets: CommandPreset[]
  size?: number
  className?: string
}) => {
  const preset = presets.find((p) => p.id === presetId)
  const brand = resolvePresetBrand(preset, presets)
  const Icon = BRAND_ICONS[brand] ?? Bot
  return (
    <Icon
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={cn('shrink-0 text-muted', className)}
    />
  )
}

export const BrandMark = ({ size = 24, className }: { size?: number; className?: string }) => {
  const uid = useId().replace(/:/g, '')
  const bgId = `as-brand-bg-${uid}`
  const leaderId = `as-brand-leader-${uid}`
  const cobaltId = `as-brand-cobalt-${uid}`
  const tealId = `as-brand-teal-${uid}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      className={cn('shrink-0', className)}
    >
      <defs>
        <linearGradient id={bgId} x1="4" y1="2" x2="24" y2="26" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#1E273B" />
          <stop offset="0.55" stopColor="#121826" />
          <stop offset="1" stopColor="#0A0E18" />
        </linearGradient>
        <linearGradient id={leaderId} x1="8" y1="5" x2="20" y2="13" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#DCE6F5" />
        </linearGradient>
        <linearGradient id={cobaltId} x1="5" y1="14" x2="14" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#60A5FA" />
          <stop offset="1" stopColor="#2563EB" />
        </linearGradient>
        <linearGradient id={tealId} x1="14" y1="15" x2="23" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#2DD4BF" />
          <stop offset="1" stopColor="#0D9488" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="26" height="26" rx="7" fill={`url(#${bgId})`} />
      <rect
        x="1.5"
        y="1.5"
        width="25"
        height="25"
        rx="6.5"
        stroke="white"
        strokeOpacity="0.16"
        strokeWidth="1"
      />
      <path
        d="M14 12.6V15.4M10.2 12.1V15.2M17.8 12.1V16"
        stroke="#94A3B8"
        strokeOpacity="0.48"
        strokeWidth="0.9"
        strokeLinecap="round"
      />
      <path d="M5.2 17.7L9.6 20.3L14 17.7V19.2L9.6 21.8L5.2 19.2Z" fill="#1D4ED8" />
      <path d="M9.6 15.1L14 17.7L9.6 20.3L5.2 17.7Z" fill={`url(#${cobaltId})`} />
      <path d="M14 18.8L18.4 21.4L22.8 18.8V20.3L18.4 22.9L14 20.3Z" fill="#0F766E" />
      <path d="M18.4 16.2L22.8 18.8L18.4 21.4L14 18.8Z" fill={`url(#${tealId})`} />
      <path d="M8 9.2L14 12.7L20 9.2V10.6L14 14.1L8 10.6Z" fill="#94A3B8" />
      <path d="M14 5.7L20 9.2L14 12.7L8 9.2Z" fill={`url(#${leaderId})`} />
      <path d="M14 7.4L16.4 8.9L14 10.4L11.6 8.9Z" fill="#3B82F6" />
      <path d="M14 7.4L16.4 8.9L14 9.5L11.6 8.9Z" fill="#93C5FD" fillOpacity="0.6" />
    </svg>
  )
}

export const RoleBadge = ({
  role,
  size = 13,
  className,
}: {
  role: NodeRole
  size?: number
  className?: string
}) => {
  if (role !== 'leader') return null
  return (
    <Crown
      size={size}
      strokeWidth={1.75}
      aria-label="Leader"
      className={cn('shrink-0 text-warning', className)}
    />
  )
}
