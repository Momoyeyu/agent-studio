import { useCallback, useEffect, useRef, useState } from 'react'
import type { NativeCatalog, NativeCommandResult } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { formatNativeCommandError } from '../native-controls-view.ts'

export type NativeCatalogLoad = 'initial' | 'refresh' | 'observe'

/**
 * A node's native catalog. `refresh` re-reads the trusted CLI help; `observe` is the explicit live
 * palette read that briefly types into the CLI. Responses from a superseded load are dropped.
 */
export const useNativeCatalog = (taskId: string, nodeId: string) => {
  const [catalog, setCatalog] = useState<NativeCatalog | null>(null)
  const [loading, setLoading] = useState<NativeCatalogLoad | null>('initial')
  const [error, setError] = useState<string | null>(null)
  const [observed, setObserved] = useState(false)
  const generation = useRef(0)

  const load = useCallback(
    (mode: NativeCatalogLoad) => {
      const current = ++generation.current
      setLoading(mode)
      setError(null)
      api
        .getNativeCommands({
          task_id: taskId,
          target: nodeId,
          ...(mode === 'refresh' ? { refresh: true } : {}),
          ...(mode === 'observe' ? { observe: true } : {}),
        })
        .then(
          (next) => {
            if (generation.current !== current) return
            setCatalog(next)
            setObserved(mode === 'observe')
            setLoading(null)
          },
          (failure: unknown) => {
            if (generation.current !== current) return
            setError(formatNativeCommandError(failure))
            setLoading(null)
          }
        )
    },
    [taskId, nodeId]
  )

  useEffect(() => {
    load('initial')
  }, [load])

  return { catalog, loading, error, observed, load }
}

/** One native command at a time; the result is whatever the kernel observed, never retried. */
export const useNativeCommandSender = (taskId: string, nodeId: string) => {
  const [result, setResult] = useState<NativeCommandResult | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)

  const send = useCallback(
    async (line: string, allowPersistent: boolean): Promise<NativeCommandResult | null> => {
      if (inFlight.current) return null
      inFlight.current = true
      setSending(true)
      setError(null)
      try {
        const next = await api.sendNativeCommand({
          task_id: taskId,
          target: nodeId,
          line,
          ...(allowPersistent ? { allow_persistent: true } : {}),
        })
        setResult(next)
        return next
      } catch (failure) {
        setResult(null)
        setError(formatNativeCommandError(failure))
        return null
      } finally {
        inFlight.current = false
        setSending(false)
      }
    },
    [taskId, nodeId]
  )

  return { result, sending, error, send }
}
