import { Copy, Minus, Square, X } from 'lucide-react'
import { useState } from 'react'
import { cn } from '@/ui'
import {
  getHostBridgeOrNull,
  isTauriRuntime,
  shouldRenderTauriWindowControls,
} from '../bridge/runtime.ts'
import { loadDefaultTauriHost, type TauriHost } from '../bridge/tauri-host.ts'

/**
 * Custom Windows caption buttons for the frameless Tauri window (3 × 46px, 48px tall = 138px within
 * the reserved 140px `WINDOWS_CAPTION_INSET_PX`). Never rendered on Electron.
 */
export const TauriWindowControls = () => {
  const bridge = getHostBridgeOrNull()
  const [maximized, setMaximized] = useState(false)
  if (!isTauriRuntime() || !shouldRenderTauriWindowControls(bridge?.kind, bridge?.platform)) {
    return null
  }
  const withHost = (action: (host: TauriHost) => void) => {
    void loadDefaultTauriHost().then(action, () => undefined)
  }
  const buttonClass =
    'titlebar-no-drag flex h-[48px] w-[46px] items-center justify-center text-muted transition-colors hover:bg-fill-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring'
  return (
    <div
      data-testid="tauri-window-controls"
      data-tauri-drag-region="false"
      className="titlebar-no-drag fixed top-0 right-0 z-50 flex h-[48px]"
    >
      <button
        type="button"
        aria-label="最小化"
        title="最小化"
        data-tauri-drag-region="false"
        className={buttonClass}
        onClick={() => withHost((host) => host.windowMinimize())}
      >
        <Minus size={15} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label={maximized ? '还原' : '最大化'}
        title={maximized ? '还原' : '最大化'}
        data-tauri-drag-region="false"
        className={buttonClass}
        onClick={() => {
          setMaximized((v) => !v)
          withHost((host) => host.windowToggleMaximize())
        }}
      >
        {maximized ? (
          <Copy size={13} strokeWidth={1.75} aria-hidden="true" />
        ) : (
          <Square size={12} strokeWidth={1.75} aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        aria-label="关闭"
        title="关闭"
        data-tauri-drag-region="false"
        className={cn(buttonClass, 'hover:bg-danger hover:text-white')}
        onClick={() => withHost((host) => host.windowClose())}
      >
        <X size={15} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  )
}
