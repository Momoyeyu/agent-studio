import { type ReactNode, StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ToastProvider, TooltipProvider, useToast } from '@/ui'
import { BUILD_IDENTITY } from '../../shared/release-channel.ts'
import { App } from './App.tsx'
import { installHostBridge } from './api.ts'
import { installProductionRefreshGuard } from './bridge/refresh-guard.ts'
import { isTauriRuntime } from './bridge/runtime.ts'
import {
  formatRestoredBackupToast,
  type KernelBootError,
  kernelBootErrorTitle,
  parseKernelBootError,
} from './bridge/tauri-host.ts'
import { bootstrapTauriBridge, type TauriRuntimeBridge } from './bridge/tauri-transport.ts'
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
}: {
  code: string
  message: string
  title?: string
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
    </div>
  </div>
)

// Tauri-only guardian layer: DB restore toast (boot-time buffered replay or restart-time restore) and
// a full-window overlay when the shell guardian trips (`host://kernel-error`, e.g. `kernel_crash_loop`).
const TauriGuardianLayer = ({ runtime }: { runtime: TauriRuntimeBridge }) => {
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
  return (
    <div className="fixed inset-0 z-[200]">
      <BootErrorView code={kernelError.code} message={kernelError.message} />
    </div>
  )
}

const renderApp = (guardian?: ReactNode) => {
  root.render(
    <StrictMode>
      <TooltipProvider>
        <ToastProvider>
          <App />
          {guardian}
        </ToastProvider>
      </TooltipProvider>
    </StrictMode>
  )
}

if (isTauriRuntime()) {
  // Electron Main already blocks packaged reload shortcuts with `app.isPackaged` (`src/main/main-window.ts`);
  // only Tauri needs the renderer-side guard, so unpackaged Electron dev runs keep their reload keys.
  installProductionRefreshGuard(window, { isDev: import.meta.env.DEV })
  // Under Tauri the native window title is owned by `host_present_badge` (T0 §2.8).
  void bootstrapTauriBridge().then(
    (runtime) => {
      installHostBridge(runtime.bridge, runtime.onReconnect, runtime.dispatchNavigate)
      try {
        renderApp(<TauriGuardianLayer runtime={runtime} />)
      } catch (err) {
        runtime.dispose()
        root.render(
          <BootErrorView
            title="界面加载失败"
            code="ui_load_failed"
            message={err instanceof Error ? err.message : String(err)}
          />
        )
      }
    },
    (err: unknown) => {
      const bootError = parseKernelBootError(err)
      root.render(<BootErrorView code={bootError.code} message={bootError.message} />)
    }
  )
} else {
  document.title = BUILD_IDENTITY.appName
  renderApp()
}
