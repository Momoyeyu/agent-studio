import type { Unsubscribe } from './host-bridge.ts'
import { type KernelBootError, parseKernelBootError } from './tauri-host.ts'

export interface BootRetrySnapshot {
  readonly error: KernelBootError
  readonly isRetrying: boolean
}

export interface BootRetryController {
  /** Referentially stable between state changes so React `useSyncExternalStore` never loops. */
  readonly getSnapshot: () => BootRetrySnapshot
  readonly subscribe: (listener: () => void) => Unsubscribe
  readonly retry: () => Promise<void>
  readonly dispose: () => void
}

/**
 * Drives the in-app Retry action on a terminal kernel boot error: ignores re-entrant clicks while a
 * retry is in flight, replaces the displayed error when a retry fails again, and hands the recovered
 * runtime to `onRecovered` on success.
 */
export const createBootRetryController = <T>({
  initialError,
  recover,
  onRecovered,
}: {
  initialError: KernelBootError
  recover: () => Promise<T>
  onRecovered: (result: T) => void
}): BootRetryController => {
  let snapshot: BootRetrySnapshot = { error: initialError, isRetrying: false }
  let disposed = false
  const listeners = new Set<() => void>()
  const publish = (next: BootRetrySnapshot) => {
    if (disposed) return
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    retry: async () => {
      if (disposed || snapshot.isRetrying) return
      publish({ error: snapshot.error, isRetrying: true })
      let result: T
      try {
        result = await recover()
      } catch (err) {
        publish({ error: parseKernelBootError(err), isRetrying: false })
        return
      }
      // Stay in the loading state: `onRecovered` immediately replaces this error view with the app.
      if (!disposed) onRecovered(result)
    },
    dispose: () => {
      disposed = true
      listeners.clear()
    },
  }
}
