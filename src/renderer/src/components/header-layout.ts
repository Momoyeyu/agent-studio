export const COMPACT_HEADER_BREAKPOINT_PX = 640
export const WINDOWS_CAPTION_INSET_PX = 140

// Reserve space for the frameless Windows window's custom caption buttons (`TauriWindowControls`)
// when `navigator.windowControlsOverlay` does not report an inset.
export const resolveTitlebarInset = (platform: string, wcoInset: number): number => {
  if (wcoInset > 0) return wcoInset
  return platform === 'win32' ? WINDOWS_CAPTION_INSET_PX : 0
}

// Only the node name may shrink; fixed siblings keep badges from overflowing onto StatusDot.
export const HEADER_NODE_CLUSTER_CLASSES = {
  row: 'flex min-w-0 flex-1 items-center gap-2 @max-[440px]:gap-1 @[600px]:gap-2.5',
  fixedItem: 'shrink-0',
  nodeName:
    'min-w-0 max-w-[180px] truncate text-[14.5px] font-semibold tracking-tight text-ink @[600px]:max-w-[240px] @[896px]:max-w-[320px]',
  badges: 'flex shrink-0 items-center gap-1.5 @max-[420px]:hidden',
} as const

export const isCompactHeaderWidth = (width: number | null): boolean =>
  width !== null && width < COMPACT_HEADER_BREAKPOINT_PX

export interface HandoffPlacement {
  isInlineHandoffVisible: boolean
  isMenuHandoffVisible: boolean
}

// The overflow menu renders in a Radix Portal outside the header's @container,
// so inline and menu handoff visibility must come from the same measured state.
export const resolveHandoffPlacement = (isCompactHeader: boolean): HandoffPlacement => ({
  isInlineHandoffVisible: !isCompactHeader,
  isMenuHandoffVisible: isCompactHeader,
})
