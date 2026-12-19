import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { IPC } from '../../src/shared/ipc.ts'

const readSrc = (rel: string) =>
  readFileSync(resolve(import.meta.dirname, '../../src', rel), 'utf8')

const MAIN_TO_RENDERER = new Set(['EVENT', 'SETTINGS_OPEN', 'NOTIFICATION_NAVIGATE'])

const matchGroups = (text: string, pattern: RegExp): [string, string][] =>
  [...text.matchAll(pattern)].map((m) => [m[1] ?? '', m[2] ?? ''])

describe('IPC wiring contracts', () => {
  it('registers a main-process handler for every renderer-to-main preload channel', () => {
    const preloadChannels = new Set(
      matchGroups(readSrc('preload/index.ts'), /\bIPC\.([A-Z_]+)\b/g).map(([key]) => key)
    )
    const registered = new Set(
      matchGroups(readSrc('main/ipc.ts'), /\bIPC\.([A-Z_]+)\b/g).map(([key]) => key)
    )

    for (const key of preloadChannels) {
      if (!MAIN_TO_RENDERER.has(key)) {
        expect(registered.has(key), `missing main handler for IPC.${key}`).toBe(true)
      }
    }
  })

  it('maps every forwarded IPC channel to an existing IPC key and kernel RPC method', () => {
    const mainIpc = readSrc('main/ipc.ts')
    const rpcMethods = new Set(
      ['kernel/control-rpc.ts', 'kernel/system-routes.ts', 'kernel/chat-diff-rpc.ts'].flatMap(
        (file) =>
          matchGroups(readSrc(file), /^ {2}(?:case )?'?([a-zA-Z][\w.]*)'?:/gm).map(
            ([method]) => method
          )
      )
    )
    const tableBody =
      mainIpc.match(/const RPC_FORWARD_CHANNELS = \[([\s\S]*?)\] as const/)?.[1] ?? ''
    const rows = matchGroups(tableBody, /\[IPC\.([A-Z_]+), '([^']+)'\]/g)

    expect(rows.length).toBeGreaterThan(20)
    for (const [ipcKey, method] of rows) {
      expect(Object.hasOwn(IPC, ipcKey), `unknown IPC.${ipcKey}`).toBe(true)
      expect(rpcMethods.has(method), `kernel control-rpc.ts has no route '${method}'`).toBe(true)
    }
  })

  it('wires node.releaseSessionConflict through shared IPC, main forwarding, preload, and kernel RPC', () => {
    expect(IPC.NODE_RELEASE_SESSION_CONFLICT).toBe('studio:node:release-session-conflict')
    expect(readSrc('main/ipc.ts')).toContain(
      "[IPC.NODE_RELEASE_SESSION_CONFLICT, 'node.releaseSessionConflict']"
    )
    expect(readSrc('kernel/control-rpc.ts')).toMatch(/^ {2}'node\.releaseSessionConflict':/m)
    const preload = readSrc('preload/index.ts')
    expect(preload).toContain('releaseSessionConflict: (task_id: string, target: string)')
    expect(preload).toContain(
      'invoke<AgentNode>(IPC.NODE_RELEASE_SESSION_CONFLICT, { task_id, target })'
    )
  })
})
