interface HookSlot {
  value?: unknown
  deps?: readonly unknown[]
  cleanup?: () => void
  ref?: { current: unknown }
}

export const createHookHarness = () => {
  const slots: HookSlot[] = []
  let cursor = 0
  let version = 0
  let pending: Array<() => void> = []
  const byTestId = new Map<string, Record<string, unknown>>()
  const alloc = (make: () => HookSlot): HookSlot => {
    const index = cursor++
    if (slots[index]) return slots[index]
    const created = make()
    slots[index] = created
    return created
  }
  const changed = (a?: readonly unknown[], b?: readonly unknown[]): boolean =>
    !a || !b || a.length !== b.length || a.some((item, i) => !Object.is(item, b[i]))
  return {
    byTestId,
    hooks: {
      useState: <T>(init: T | (() => T)) => {
        const slot = alloc(() => ({
          value: typeof init === 'function' ? (init as () => T)() : init,
        }))
        const set = (next: T | ((prev: T) => T)) => {
          const value =
            typeof next === 'function' ? (next as (prev: T) => T)(slot.value as T) : next
          if (Object.is(slot.value, value)) return
          slot.value = value
          version += 1
        }
        return [slot.value as T, set] as const
      },
      useRef: <T>(initial: T) => alloc(() => ({ ref: { current: initial } })).ref as { current: T },
      useEffect: (fn: () => (() => void) | undefined, deps?: readonly unknown[]) => {
        const slot = alloc(() => ({}))
        if (!changed(slot.deps, deps)) return
        slot.deps = deps ? [...deps] : undefined
        pending.push(() => {
          slot.cleanup?.()
          const cleanup = fn()
          slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        })
      },
    },
    version: () => version,
    begin: () => {
      cursor = 0
      byTestId.clear()
    },
    flush: () => {
      while (pending.length > 0) {
        const batch = pending
        pending = []
        for (const run of batch) run()
      }
    },
    reset: () => {
      for (const slot of slots) slot.cleanup?.()
      slots.length = 0
      pending = []
      cursor = 0
      byTestId.clear()
    },
    propsOf: (testId: string): Record<string, unknown> => {
      const found = byTestId.get(testId)
      if (!found) throw new Error(`Control not rendered: ${testId}`)
      return found
    },
  }
}

export const hookHarness = createHookHarness()

export const settle = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

export const deferred = <T>() => {
  let resolve: (value: T) => void = () => {}
  let reject: (reason: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
