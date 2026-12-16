export const DEFAULT_INITIAL_VIEWPORT_WAIT_MS = 1500

export interface InitialViewportGate {
  notifyResize: () => void
  wait: () => Promise<void>
}

// Cold-start auto-recovery otherwise spawns PTYs at DEFAULT_COLS before the renderer mounts
// Stage and reports its real grid size (notably when reopening straight into Chat view).
export const createInitialViewportGate = (
  timeoutMs = DEFAULT_INITIAL_VIEWPORT_WAIT_MS
): InitialViewportGate => {
  let reported = false
  const waiters = new Set<() => void>()
  return {
    notifyResize: () => {
      if (reported) return
      reported = true
      for (const finish of waiters) finish()
      waiters.clear()
    },
    wait: () => {
      if (reported || timeoutMs <= 0) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          waiters.delete(finish)
          resolve()
        }
        const timer = setTimeout(finish, timeoutMs)
        timer.unref?.()
        waiters.add(finish)
      })
    },
  }
}
