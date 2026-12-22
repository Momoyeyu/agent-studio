import { Check, Copy, RefreshCw } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { Button, cn, ErrorAlert, formatErrorMessage, IconButton, useCopy, useToast } from '@/ui'
import { formatNativeLaunchError } from '../native-controls-view.ts'
import { formatCliInstallToast, parseCliNotInstalledError } from '../preset-availability.ts'
import { refreshPresets, usePresetRefresh } from '../store-presets.ts'

export const CLI_INSTALL_TOAST_DURATION_MS = 10000

/** Monospace install command / URL with a one-click copy button; phrasing content only (safe in `<p>`). */
export const InstallHintCopyRow = ({ hint, className }: { hint: string; className?: string }) => {
  const { copied, copy } = useCopy()
  return (
    <span className={cn('inline-flex min-w-0 max-w-full items-center gap-1', className)}>
      <code
        title={hint}
        className="min-w-0 rounded-[var(--as-radius-xs)] border border-line bg-app px-1.5 py-0.5 font-mono text-[11.5px] break-all text-ink select-text"
      >
        {hint}
      </code>
      <IconButton
        size="xs"
        tooltip={copied ? '已复制' : '复制安装方式'}
        aria-label={copied ? '已复制安装方式' : '复制安装方式'}
        onClick={() => void copy(hint, '已复制安装方式')}
      >
        {copied ? <Check className="text-success" /> : <Copy />}
      </IconButton>
    </span>
  )
}

/** One-line notice under a picker when the current preset is hidden because it is uninstalled. */
export const PresetUnavailableNotice = ({
  message,
  onOpenPresetSettings,
  className,
}: {
  message: string
  onOpenPresetSettings?: () => void
  className?: string
}) => (
  <div
    data-testid="preset-unavailable-notice"
    className={cn(
      'flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-warning',
      className
    )}
  >
    <span role="status">{message}</span>
    {onOpenPresetSettings && (
      <Button
        variant="ghost"
        size="sm"
        onClick={onOpenPresetSettings}
        className="h-6 px-2 text-[12px] text-warning"
      >
        前往设置安装
      </Button>
    )}
  </div>
)

/** Uses `aria-disabled` while probing so keyboard focus is not stranded inside dialogs. */
export const PresetRefreshButton = ({
  refreshing,
  onRefresh,
  className,
}: {
  refreshing: boolean
  onRefresh: () => void
  className?: string
}) => (
  <IconButton
    size="xs"
    tooltip="重新检测 CLI 安装状态"
    aria-label="重新检测 CLI 安装状态"
    aria-busy={refreshing || undefined}
    aria-disabled={refreshing || undefined}
    onClick={() => {
      if (!refreshing) onRefresh()
    }}
    className={cn('aria-disabled:opacity-40', className)}
  >
    <RefreshCw className={cn(refreshing && 'motion-safe:animate-spin')} />
  </IconButton>
)

/** Manual refresh state + toast feedback when the probe RPC itself fails. */
export const useForceRefreshPresets = () => {
  const toast = useToast()
  const { refreshing, refreshPresets: runRefresh } = usePresetRefresh()
  const forceRefresh = useCallback(async () => {
    if (await runRefresh({ force: true })) return
    toast.error('检测 CLI 安装状态失败，请稍后重试')
  }, [runRefresh, toast])
  return { refreshing, forceRefresh }
}

/** Dialog inline error: identical to `ErrorAlert` unless the kernel returned an `install_hint`. */
export const CliInstallErrorAlert = ({
  message,
  installHint = '',
  className,
}: {
  message: string
  installHint?: string
  className?: string
}) => {
  if (!message) return null
  if (!installHint) return <ErrorAlert message={message} className={className} />
  return (
    <div
      role="alert"
      data-error-code="cli_not_installed"
      className={cn(
        'space-y-1.5 rounded-as-sm bg-danger-soft px-3.5 py-2.5 text-[13px] text-danger select-text',
        className
      )}
    >
      <p>{message}</p>
      <p className="flex flex-wrap items-center gap-1.5 text-[12px] text-muted">
        <span className="shrink-0">官方安装方式</span>
        <InstallHintCopyRow hint={installHint} />
      </p>
    </div>
  )
}

export interface LaunchErrorState {
  message: string
  installHint: string
}

const EMPTY_LAUNCH_ERROR: LaunchErrorState = { message: '', installHint: '' }

export const toLaunchErrorState = (err: unknown): LaunchErrorState => {
  const info = parseCliNotInstalledError(err)
  if (info) return info
  // Launch-option rejections carry English kernel text; show the localized reason instead.
  return { message: formatNativeLaunchError(err) ?? formatErrorMessage(err), installHint: '' }
}

/** Dialog launch-error state; a `cli_not_installed` rejection also forces a preset re-probe. */
export const useLaunchError = () => {
  const [state, setState] = useState<LaunchErrorState>(EMPTY_LAUNCH_ERROR)
  const clearError = useCallback(() => setState(EMPTY_LAUNCH_ERROR), [])
  const captureError = useCallback((err: unknown) => {
    setState(toLaunchErrorState(err))
    if (parseCliNotInstalledError(err)) void refreshPresets({ force: true })
  }, [])
  return useMemo(
    () => ({
      error: state.message,
      installHint: state.installHint,
      clearError,
      captureError,
    }),
    [state, clearError, captureError]
  )
}

/** Toast sink for launch/restart actions outside dialogs; non-CLI errors keep the exact prior text. */
export const reportLaunchError = (toast: ReturnType<typeof useToast>, err: unknown): void => {
  const info = parseCliNotInstalledError(err)
  if (!info) {
    toast.error(formatNativeLaunchError(err) ?? formatErrorMessage(err))
    return
  }
  toast.error(formatCliInstallToast(info), { duration: CLI_INSTALL_TOAST_DURATION_MS })
  void refreshPresets({ force: true })
}
