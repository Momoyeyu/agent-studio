import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createKernelHttpApi } from '../../src/renderer/src/bridge/kernel-rpc-map.ts'

const readSrc = (rel: string) =>
  readFileSync(resolve(import.meta.dirname, '../../src', rel), 'utf8')

const KERNEL_ROUTE_FILES = [
  'kernel/control-rpc.ts',
  'kernel/project-task-rpc.ts',
  'kernel/system-routes.ts',
  'kernel/chat-diff-rpc.ts',
  'kernel/session-history-rpc.ts',
  'kernel/native-controls-rpc.ts',
]

// Routes intentionally not called by the renderer: host lifecycle (`shutdown`) and `studio` CLI only.
const NON_RENDERER_ROUTES = [
  'message.inbox',
  'node.escalate',
  'node.keys',
  'node.peek',
  'node.status',
  'node.tree',
  'node.whoami',
  'report.create',
  'shutdown',
  'task.list',
]

const extractCanonicalRoutes = (): Set<string> => {
  const routes = new Set<string>()
  for (const file of KERNEL_ROUTE_FILES) {
    const src = readSrc(file)
    for (const block of src.matchAll(/Record<string, RpcHandler> = \{([\s\S]*?)\n\}/g)) {
      for (const m of (block[1] ?? '').matchAll(/^ {2}(?:'([\w.]+)'|([A-Za-z_]\w*)):/gm)) {
        routes.add(m[1] ?? m[2] ?? '')
      }
    }
  }
  return routes
}

const extractAliases = (): Array<[string, string]> => {
  const block =
    readSrc('kernel/control-rpc.ts').match(
      /RPC_ALIASES = new Map<string, string>\(\[([\s\S]*?)\n\]\)/
    )?.[1] ?? ''
  return [...block.matchAll(/\['([^']+)',\s*'([^']+)'\]/g)].map((m) => [m[1] ?? '', m[2] ?? ''])
}

const extractRendererRoutes = (): { httpRoutes: string[]; wsFallbackRoutes: string[] } => {
  const httpRoutes = [
    ...readSrc('renderer/src/bridge/kernel-rpc-map.ts').matchAll(
      /\bcall(?:<[^>]*>)?\(\s*'([^']+)'/g
    ),
  ].map((m) => m[1] ?? '')
  const wsFallbackRoutes = [
    ...readSrc('renderer/src/bridge/kernel-transport.ts').matchAll(/\bctx\.call\(\s*'([^']+)'/g),
  ].map((m) => m[1] ?? '')
  return { httpRoutes, wsFallbackRoutes }
}

describe('renderer bridge ↔ kernel RPC wiring contracts', () => {
  it('maps every renderer HTTP/WS route to a canonical kernel RPC route', () => {
    const canonical = extractCanonicalRoutes()
    const api = createKernelHttpApi({
      call: async () => undefined as never,
      onUiSettingsChanged: () => {},
    })
    const { httpRoutes, wsFallbackRoutes } = extractRendererRoutes()

    expect(Object.keys(api)).toHaveLength(66)
    expect(httpRoutes).toHaveLength(66)
    expect(new Set(httpRoutes).size).toBe(66)
    expect(wsFallbackRoutes.sort()).toEqual(['terminal.composing', 'terminal.input'])
    for (const route of [...httpRoutes, ...wsFallbackRoutes]) {
      expect(canonical.has(route), `kernel has no canonical route '${route}'`).toBe(true)
    }
  })

  it('keeps RPC_ALIASES pointing at canonical routes without shadowing them', () => {
    const canonical = extractCanonicalRoutes()
    const aliases = extractAliases()
    expect(aliases).toContainEqual(['node.switch', 'node.handoff'])
    for (const [alias, target] of aliases) {
      expect(canonical.has(target), `alias '${alias}' targets unknown route '${target}'`).toBe(true)
      expect(canonical.has(alias), `alias '${alias}' shadows a canonical route`).toBe(false)
    }
  })

  it('leaves only CLI and host-lifecycle routes unmapped by the renderer', () => {
    const canonical = extractCanonicalRoutes()
    const { httpRoutes, wsFallbackRoutes } = extractRendererRoutes()
    const used = new Set([...httpRoutes, ...wsFallbackRoutes])
    const unmapped = [...canonical].filter((route) => !used.has(route)).sort()
    expect(unmapped).toEqual(NON_RENDERER_ROUTES)
  })

  it('maps bridge method names and payloads onto kernel route names', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> | undefined }> = []
    const api = createKernelHttpApi({
      call: async (method, body) => {
        calls.push({ method, body })
        return undefined as never
      },
      onUiSettingsChanged: () => {},
    })

    await api.releaseSessionConflict('t-1', 'worker-a')
    await api.handoffNode({ task_id: 't-1', target: 'n-1', handoff: true })
    await api.updateSettings({ auto_restore_on_startup: false, bogus: 1 } as never)
    await api.listPresets()
    await api.listPresets({ refresh: true })
    await api.listPresets({ refresh: false })
    await api.installPreset('kimi')
    await api.installPreset('kimi', 'update')
    await api.listPresetInstalls()

    expect(calls[0]).toEqual({
      method: 'node.releaseSessionConflict',
      body: { task_id: 't-1', target: 'worker-a' },
    })
    expect(calls[1]).toEqual({
      method: 'node.handoff',
      body: { task_id: 't-1', target: 'n-1', handoff: true },
    })
    expect(calls[2]).toEqual({
      method: 'settings.update',
      body: { auto_restore_on_startup: false },
    })
    expect(calls[3]).toEqual({ method: 'preset.list', body: {} })
    expect(calls[4]).toEqual({ method: 'preset.list', body: { refresh: true } })
    expect(calls[5]).toEqual({ method: 'preset.list', body: {} })
    expect(calls[6]).toEqual({ method: 'preset.install', body: { id: 'kimi' } })
    expect(calls[7]).toEqual({ method: 'preset.install', body: { id: 'kimi', action: 'update' } })
    expect(calls[8]).toEqual({ method: 'preset.installStatus', body: {} })
  })
})
