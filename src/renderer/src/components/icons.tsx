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
  size = 15,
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
