export const COMPACT_HEADER_BREAKPOINT_PX = 600
export const WINDOWS_CAPTION_INSET_PX = 140

// Electron's WebContentsView does not expose navigator.windowControlsOverlay on Windows,
// while titleBarOverlay keeps the native caption buttons visible when windowed or maximized.
export const resolveTitlebarInset = (platform: string, wcoInset: number): number => {
  if (wcoInset > 0) return wcoInset
  return platform === 'win32' ? WINDOWS_CAPTION_INSET_PX : 0
}

// Only the node name may shrink; fixed siblings keep badges from overflowing onto StatusDot.
export const HEADER_NODE_CLUSTER_CLASSES = {
  row: 'flex min-w-0 flex-1 items-center gap-2 @[600px]:gap-2.5',
  fixedItem: 'shrink-0',
  nodeName:
    'min-w-0 max-w-[140px] truncate text-[14.5px] font-semibold tracking-tight text-ink @[600px]:max-w-[180px] @[896px]:max-w-[220px]',
  badges: 'flex shrink-0 items-center gap-1.5',
} as const

export const isCompactHeaderWidth = (width: number | null): boolean =>
  width !== null && width < COMPACT_HEADER_BREAKPOINT_PX

export interface RestartPlacement {
  isInlineRestartVisible: boolean
  isMenuRestartVisible: boolean
}

// The overflow menu renders in a Radix Portal outside the header's @container,
// so inline and menu restart visibility must come from the same measured state.
export const resolveRestartPlacement = (
  isLive: boolean,
  isCompactHeader: boolean
): RestartPlacement => ({
  isInlineRestartVisible: isLive && !isCompactHeader,
  isMenuRestartVisible: isLive && isCompactHeader,
})
