export const COMPACT_HEADER_BREAKPOINT_PX = 600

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
