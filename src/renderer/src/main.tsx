import { RotateCw } from 'lucide-react'
import { type ReactNode, StrictMode, useEffect, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { Button, ToastProvider, TooltipProvider, useToast } from '@/ui'
import { App } from './App.tsx'
import { installHostBridge } from './api.ts'
import { type BootRetryController, createBootRetryController } from './bridge/boot-retry.ts'
import { installProductionRefreshGuard } from './bridge/refresh-guard.ts'
import {
  formatRestoredBackupToast,
  type KernelBootError,
  kernelBootErrorTitle,
  kernelBootRetryLabel,
  parseKernelBootError,
} from './bridge/tauri-host.ts'
import {
  bootstrapTauriBridge,
  retryTauriBridge,
  type TauriRuntimeBridge,
} from './bridge/tauri-transport.ts'
import './index.css'

const RESTORE_TOAST_DURATION_MS = 8_000

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Missing #root element')
}
const root = createRoot(rootElement)

const BootErrorView = ({
  code,
  message,
  title,
  onRetry,
  isRetrying = false,
}: {
  code: string
  message: string
  title?: string
  onRetry?: () => void
  isRetrying?: boolean
}) => (
  <div className="flex h-full items-center justify-center bg-app p-6 text-ink select-text">
    <div
      role="alert"
      data-kernel-boot-error={code}
      className="max-w-[460px] space-y-2 rounded-[var(--as-radius-lg)] border border-line bg-panel px-5 py-4 shadow-popover"
    >
      <p className="text-[14px] font-semibold">{title ?? kernelBootErrorTitle(code)}</p>
      <p className="font-mono text-[11.5px] text-faint">{code}</p>
      <p className="text-[13px] leading-relaxed break-words text-muted">{message}</p>
      {onRetry && (
        <div className="pt-2">
          <Button variant="secondary" size="sm" loading={isRetrying} onClick={onRetry}>
            <RotateCw />
            {kernelBootRetryLabel()}
          </Button>
        </div>
      )}
    </div>
  </div>
)

const RetryableBootErrorView = ({ controller }: { controller: BootRetryController }) => {
  const { error, isRetrying } = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  return (
    <BootErrorView
      code={error.code}
      message={error.message}
      isRetrying={isRetrying}
      onRetry={() => void controller.retry()}
    />
  )
}

// Owns one retry controller per guardian error so dismissing the overlay (on recovery) disposes it.
const KernelErrorOverlay = ({
  error,
  onRecovered,
}: {
  error: KernelBootError
  onRecovered: (runtime: TauriRuntimeBridge) => void
}) => {
  const [controller] = useState(() =>
    createBootRetryController({ initialError: error, recover: recoverRuntime, onRecovered })
  )
  useEffect(() => () => controller.dispose(), [controller])
  return (
    <div className="fixed inset-0 z-[200]">
      <RetryableBootErrorView controller={controller} />
    </div>
  )
}

// Tauri-only guardian layer: DB restore toast (boot-time buffered replay or restart-time restore) and
// a full-window overlay when the shell guardian trips (`host://kernel-error`, e.g. `kernel_crash_loop`).
const TauriGuardianLayer = ({
  runtime,
  onRecovered,
}: {
  runtime: TauriRuntimeBridge
  onRecovered: (runtime: TauriRuntimeBridge) => void
}) => {
  const toast = useToast()
  const [kernelError, setKernelError] = useState<KernelBootError | null>(null)
  useEffect(() => {
    const unsubRestored = runtime.subscribeRestoredFromBackup((restored) => {
      toast.info(formatRestoredBackupToast(restored), { duration: RESTORE_TOAST_DURATION_MS })
    })
    const unsubError = runtime.subscribeKernelError(setKernelError)
    return () => {
      unsubRestored()
      unsubError()
    }
  }, [runtime, toast])
  if (!kernelError) return null
  return <KernelErrorOverlay error={kernelError} onRecovered={onRecovered} />
}

// Remounts `<App />` on every recovery: stores capture `onKernelReconnect` at subscribe time, so a
// fresh runtime (new kernel port + token) needs a fresh mount to re-subscribe and re-hydrate.
const renderApp = (guardian?: ReactNode, generation = 0) => {
  root.render(
    <StrictMode>
      <TooltipProvider>
        <ToastProvider>
          <App key={generation} />
          {guardian}
        </ToastProvider>
      </TooltipProvider>
    </StrictMode>
  )
}

let activeRuntime: TauriRuntimeBridge | null = null
let bootGeneration = 0

const recoverRuntime = async (): Promise<TauriRuntimeBridge> => {
  const next = await retryTauriBridge()
  activeRuntime?.dispose()
  return next
}

const mountRuntime = (runtime: TauriRuntimeBridge) => {
  activeRuntime = runtime
  bootGeneration += 1
  installHostBridge(runtime.bridge, runtime.onReconnect, runtime.dispatchNavigate)
  try {
    renderApp(
      <TauriGuardianLayer key={bootGeneration} runtime={runtime} onRecovered={mountRuntime} />,
      bootGeneration
    )
  } catch (err) {
    runtime.dispose()
    activeRuntime = null
    root.render(
      <BootErrorView
        title="界面加载失败"
        code="ui_load_failed"
        message={err instanceof Error ? err.message : String(err)}
      />
    )
  }
}

// The native window title is owned by `host_present_badge` (T0 §2.8).
installProductionRefreshGuard(window, { isDev: import.meta.env.DEV })
void bootstrapTauriBridge().then(mountRuntime, (err: unknown) => {
  const controller = createBootRetryController({
    initialError: parseKernelBootError(err),
    recover: recoverRuntime,
    onRecovered: mountRuntime,
  })
  root.render(<RetryableBootErrorView controller={controller} />)
})
