import { Crown, Terminal } from 'lucide-react'
import { useId, useState } from 'react'
import { cn } from '@/ui'
import type { CommandPreset, NodeRole } from '../../../shared/types.ts'
import agyIcon from '../assets/cli-icons/agy.png'
import claudeIcon from '../assets/cli-icons/claude.png'
import codexIcon from '../assets/cli-icons/codex.png'
import geminiIcon from '../assets/cli-icons/gemini.png'
import kimiIcon from '../assets/cli-icons/kimi.png'
import opencodeIcon from '../assets/cli-icons/opencode.svg'
import qwenIcon from '../assets/cli-icons/qwen.png'

interface CliLogoSpec {
  src: string
  surface: string
  label: string
}

const CLI_LOGOS: Record<string, CliLogoSpec> = {
  claude: { src: claudeIcon, surface: '#f7f5f2', label: 'Claude Code' },
  codex: { src: codexIcon, surface: '#f4f4f4', label: 'Codex' },
  gemini: { src: geminiIcon, surface: '#f4f4f4', label: 'Gemini CLI' },
  kimi: { src: kimiIcon, surface: '#f4f8ff', label: 'Kimi Code' },
  agy: { src: agyIcon, surface: '#f4f4f4', label: 'Antigravity CLI' },
  opencode: { src: opencodeIcon, surface: '#f4f4f4', label: 'OpenCode' },
  qwen: { src: qwenIcon, surface: '#f4f8ff', label: 'Qwen Code' },
}

const inferCliFamilyFromCommand = (command: string | null | undefined): string | null => {
  if (!command?.trim()) return null
  const tokens = command
    .trim()
    .split(/\s+/)
    .filter((tok) => tok && tok !== 'env' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok))
  for (const tok of tokens.slice(0, 4)) {
    if (tok.startsWith('-')) continue
    const clean = tok
      .replace(/^["']|["']$/g, '')
      .replace(/^.*[\\/]/, '')
      .toLowerCase()
      .replace(/\.(cmd|bat|exe|ps1)$/u, '')
    if (CLI_LOGOS[clean]) return clean
    if (clean === 'claude-code') return 'claude'
    if (clean === 'gemini-cli') return 'gemini'
    if (clean === 'qwen-code') return 'qwen'
    if (clean === 'opencode-ai') return 'opencode'
    if (clean === 'kimi-cli') return 'kimi'
  }
  return null
}

export const resolveCliFamily = (
  preset: CommandPreset | undefined,
  presets: CommandPreset[],
  startupCommand?: string | null,
  fallbackBrand?: string | null
): string => {
  const startupFamily = inferCliFamilyFromCommand(startupCommand)
  if (startupFamily) return startupFamily
  if (!preset) return fallbackBrand && CLI_LOGOS[fallbackBrand] ? fallbackBrand : 'generic'
  if (preset.base_preset_id) {
    const basePreset = presets.find((candidate) => candidate.id === preset.base_preset_id)
    if (basePreset) return resolveCliFamily(basePreset, presets)
    return preset.base_preset_id
  }
  return CLI_LOGOS[preset.id] ? preset.id : (inferCliFamilyFromCommand(preset.command) ?? 'generic')
}

export const CliIcon = ({
  presetId,
  presets,
  startupCommand,
  fallbackBrand,
  size = 18,
  className,
}: {
  presetId: string
  presets: CommandPreset[]
  startupCommand?: string | null
  fallbackBrand?: string | null
  size?: number
  className?: string
}) => {
  const preset = presets.find((candidate) => candidate.id === presetId)
  const cliFamily = resolveCliFamily(preset, presets, startupCommand, fallbackBrand)
  const logo = CLI_LOGOS[cliFamily]
  const isAlias = Boolean(preset?.base_preset_id)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)

  if (!logo || failedSrc === logo.src) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-[5px] border border-line bg-fill-2 text-muted',
          className
        )}
        style={{ width: size, height: size }}
      >
        <Terminal size={Math.max(11, Math.round(size * 0.62))} strokeWidth={1.85} />
      </span>
    )
  }

  const innerSize = Math.max(12, Math.round(size * 0.78))
  const badgeSize = Math.max(8, Math.round(size * 0.44))

  return (
    <span
      data-cli-brand={cliFamily}
      data-cli-alias={isAlias || undefined}
      aria-hidden="true"
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[5px] border border-line',
        className
      )}
      style={{
        width: size,
        height: size,
        backgroundColor: logo.surface,
      }}
    >
      <img
        src={logo.src}
        alt=""
        decoding="sync"
        width={innerSize}
        height={innerSize}
        onError={() => setFailedSrc(logo.src)}
        className="pointer-events-none select-none"
        style={{ width: innerSize, height: innerSize, objectFit: 'contain' }}
      />
      {isAlias && (
        <span
          className="absolute right-0 bottom-0 flex items-center justify-center rounded-tl-[3px] border-t border-l border-line bg-panel text-accent"
          style={{ width: badgeSize, height: badgeSize }}
        >
          <Terminal size={Math.max(6, Math.round(badgeSize * 0.68))} strokeWidth={2.5} />
        </span>
      )}
    </span>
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
