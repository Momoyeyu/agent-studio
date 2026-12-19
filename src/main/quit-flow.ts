import { app } from 'electron'
import type { KernelClient } from './kernel-client.ts'

export const installQuitFlow = (input: { getKernel: () => KernelClient | null }): void => {
  let quitting = false

  app.on('before-quit', (event) => {
    const kernel = input.getKernel()
    if (quitting || !kernel) return
    event.preventDefault()
    quitting = true

    const forceQuitTimer = setTimeout(() => app.exit(0), 11_000)
    forceQuitTimer.unref()
    void kernel
      .stop()
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(forceQuitTimer)
        app.exit(0)
      })
  })
}
