import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ToastProvider, TooltipProvider } from '@/ui'
import { BUILD_IDENTITY } from '../../shared/release-channel.ts'
import { App } from './App.tsx'
import { installHostBridge } from './api.ts'
import { installProductionRefreshGuard } from './bridge/refresh-guard.ts'
import { isTauriRuntime } from './bridge/runtime.ts'
import { parseKernelBootError } from './bridge/tauri-host.ts'
import { bootstrapTauriBridge } from './bridge/tauri-transport.ts'
import './index.css'

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Missing #root element')
}
const root = createRoot(rootElement)

const renderApp = () => {
  root.render(
    <StrictMode>
      <TooltipProvider>
        <ToastProvider>
          <App />
        </ToastProvider>
      </TooltipProvider>
    </StrictMode>
  )
}

const BootErrorView = ({
  title,
  code,
  message,
}: {
  title: string
  code: string
  message: string
}) => (
  <div className="flex h-full items-center justify-center bg-app p-6 text-ink select-text">
    <div
      role="alert"
      data-kernel-boot-error={code}
      className="max-w-[460px] space-y-2 rounded-[var(--as-radius-lg)] border border-line bg-panel px-5 py-4 shadow-popover"
    >
      <p className="text-[14px] font-semibold">{title}</p>
      <p className="font-mono text-[11.5px] text-faint">{code}</p>
      <p className="text-[13px] leading-relaxed break-words text-muted">{message}</p>
    </div>
  </div>
)

if (isTauriRuntime()) {
  // Electron Main already blocks packaged reload shortcuts with `app.isPackaged` (`src/main/main-window.ts`);
  // only Tauri needs the renderer-side guard, so unpackaged Electron dev runs keep their reload keys.
  installProductionRefreshGuard(window, { isDev: import.meta.env.DEV })
  // Under Tauri the native window title is owned by `host_present_badge` (T0 §2.8).
  void bootstrapTauriBridge().then(
    (runtime) => {
      installHostBridge(runtime.bridge, runtime.kernel.onReconnect, runtime.dispatchNavigate)
      try {
        renderApp()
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
      root.render(
        <BootErrorView title="本地内核启动失败" code={bootError.code} message={bootError.message} />
      )
    }
  )
} else {
  document.title = BUILD_IDENTITY.appName
  renderApp()
}
