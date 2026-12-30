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
  'kernel/llm/llm-routes.ts',
  'kernel/voice-polish/voice-polish-routes.ts',
]

// Routes intentionally not called by the renderer: host lifecycle (`shutdown`), `studio` CLI only,
// and the message.* user-prompt routes until the Chat resend UI maps them.
const NON_RENDERER_ROUTES = [
  'message.dismiss',
  'message.inbox',
  'message.resend',
  'message.unconfirmed',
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

    expect(Object.keys(api)).toHaveLength(77)
    expect(httpRoutes).toHaveLength(77)
    expect(new Set(httpRoutes).size).toBe(77)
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
    const calls: Array<{
      method: string
      body: Record<string, unknown> | undefined
      options: { signal?: AbortSignal } | undefined
    }> = []
    const api = createKernelHttpApi({
      call: async (method, body, options) => {
        calls.push({ method, body, options })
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
      options: undefined,
    })
    expect(calls[1]).toEqual({
      method: 'node.handoff',
      body: { task_id: 't-1', target: 'n-1', handoff: true },
      options: undefined,
    })
    expect(calls[2]).toEqual({
      method: 'settings.update',
      body: { auto_restore_on_startup: false },
      options: undefined,
    })
    expect(calls[3]).toEqual({ method: 'preset.list', body: {}, options: undefined })
    expect(calls[4]).toEqual({
      method: 'preset.list',
      body: { refresh: true },
      options: undefined,
    })
    expect(calls[5]).toEqual({ method: 'preset.list', body: {}, options: undefined })
    expect(calls[6]).toEqual({ method: 'preset.install', body: { id: 'kimi' }, options: undefined })
    expect(calls[7]).toEqual({
      method: 'preset.install',
      body: { id: 'kimi', action: 'update' },
      options: undefined,
    })
    expect(calls[8]).toEqual({ method: 'preset.installStatus', body: {}, options: undefined })

    const controller = new AbortController()
    await api.getLlmConfig()
    await api.updateLlmConfig({ base_url: 'http://127.0.0.1:11434/v1', api_key: null })
    await api.testLlmConnection()
    await api.testLlmConnection({ model: 'gpt-4o-mini' })
    await api.getVoiceSettings()
    await api.updateVoiceSettings({ polish_enabled: true })
    await api.polishVoiceTranscript({ request_id: 'r-1', text: 'hello' }, controller.signal)
    await api.polishVoiceTranscript({ request_id: 'r-2', text: 'hello' })
    await api.cancelVoicePolish('r-1')

    expect(calls.slice(9)).toEqual([
      { method: 'llm.getConfig', body: {}, options: undefined },
      {
        method: 'llm.updateConfig',
        body: { base_url: 'http://127.0.0.1:11434/v1', api_key: null },
        options: undefined,
      },
      { method: 'llm.testConnection', body: {}, options: undefined },
      { method: 'llm.testConnection', body: { model: 'gpt-4o-mini' }, options: undefined },
      { method: 'voice.getSettings', body: {}, options: undefined },
      { method: 'voice.updateSettings', body: { polish_enabled: true }, options: undefined },
      {
        method: 'voice.polish',
        body: { request_id: 'r-1', text: 'hello' },
        options: { signal: controller.signal },
      },
      { method: 'voice.polish', body: { request_id: 'r-2', text: 'hello' }, options: undefined },
      { method: 'voice.cancelPolish', body: { request_id: 'r-1' }, options: undefined },
    ])
  })
})
