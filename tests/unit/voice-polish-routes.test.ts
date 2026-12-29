import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { llmRoutes } from '../../src/kernel/llm/llm-routes.ts'
import { readRpcErrorFields, StudioRpcError } from '../../src/kernel/rpc-error.ts'
import type { CallerContext, RpcDeps } from '../../src/kernel/rpc-helpers.ts'
import type { StudioService } from '../../src/kernel/service.ts'
import { voicePolishRoutes } from '../../src/kernel/voice-polish/voice-polish-routes.ts'
import { VoicePolishService } from '../../src/kernel/voice-polish/voice-polish-service.ts'

const SECRET = 'test-secret-key-9f8e7d6c'
const MASTER: CallerContext = { isMaster: true, node: null }
const AGENT: CallerContext = { isMaster: false, node: null }

const createDeps = (db: StudioDb, voicePolish = new VoicePolishService({ db })): RpcDeps => ({
  service: { db, voicePolish } as unknown as StudioService,
  broadcast: () => undefined,
})

const callRoute = async (
  routes: Record<string, NonNullable<(typeof llmRoutes)[string]>>,
  name: string,
  ctx: CallerContext,
  body: Record<string, unknown>,
  deps: RpcDeps
): Promise<unknown> => {
  const handler = routes[name]
  if (!handler) throw new Error(`Missing route: ${name}`)
  return handler(ctx, body, deps)
}

describe('llm.* and voice.* RPC routes', () => {
  const servers: Server[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(
      servers
        .splice(0)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
    )
  })

  it('exposes exactly the 7 frozen routes, all master-only', async () => {
    const db = new StudioDb(':memory:')
    const deps = createDeps(db)
    try {
      expect(Object.keys(llmRoutes).sort()).toEqual([
        'llm.getConfig',
        'llm.testConnection',
        'llm.updateConfig',
      ])
      expect(Object.keys(voicePolishRoutes).sort()).toEqual([
        'voice.cancelPolish',
        'voice.getSettings',
        'voice.polish',
        'voice.updateSettings',
      ])
      for (const [routes, names] of [
        [llmRoutes, Object.keys(llmRoutes)],
        [voicePolishRoutes, Object.keys(voicePolishRoutes)],
      ] as const) {
        for (const name of names) {
          await expect(
            callRoute(routes, name, AGENT, { request_id: 'r-1', text: '你好' }, deps)
          ).rejects.toThrow(/master permissions/)
        }
      }
    } finally {
      db.close()
    }
  })

  it('gates voice.updateSettings on a configured LLM and keeps the two records independent', async () => {
    const db = new StudioDb(':memory:')
    const deps = createDeps(db)
    try {
      let caught: unknown
      try {
        await callRoute(
          voicePolishRoutes,
          'voice.updateSettings',
          MASTER,
          { polish_enabled: true },
          deps
        )
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(StudioRpcError)
      expect(readRpcErrorFields(caught).code).toBe('llm_not_configured')
      expect(await callRoute(voicePolishRoutes, 'voice.getSettings', MASTER, {}, deps)).toEqual({
        polish_enabled: false,
        polish_active: false,
        llm_configured: false,
      })

      // Remote endpoint without a key is still not configured.
      await callRoute(
        llmRoutes,
        'llm.updateConfig',
        MASTER,
        { base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
        deps
      )
      await expect(
        callRoute(voicePolishRoutes, 'voice.updateSettings', MASTER, { polish_enabled: true }, deps)
      ).rejects.toMatchObject({ code: 'llm_not_configured' })

      await callRoute(llmRoutes, 'llm.updateConfig', MASTER, { api_key: SECRET }, deps)
      expect(
        await callRoute(
          voicePolishRoutes,
          'voice.updateSettings',
          MASTER,
          { polish_enabled: true },
          deps
        )
      ).toEqual({ polish_enabled: true, polish_active: true, llm_configured: true })

      // Clearing the LLM key drops polish_active without mutating the stored voice intent.
      await callRoute(llmRoutes, 'llm.updateConfig', MASTER, { api_key: null }, deps)
      expect(await callRoute(voicePolishRoutes, 'voice.getSettings', MASTER, {}, deps)).toEqual({
        polish_enabled: true,
        polish_active: false,
        llm_configured: false,
      })
      const llmView = await callRoute(llmRoutes, 'llm.getConfig', MASTER, {}, deps)
      expect(JSON.stringify(llmView)).not.toContain(SECRET)
    } finally {
      db.close()
    }
  })

  it('validates voice.polish and voice.cancelPolish bodies with invalid_request', async () => {
    const db = new StudioDb(':memory:')
    const deps = createDeps(db)
    try {
      for (const body of [
        { text: '你好' },
        { request_id: '  ', text: '你好' },
        { request_id: 'r-1' },
        { request_id: 'r-1', text: 42 },
      ]) {
        let caught: unknown
        try {
          await callRoute(voicePolishRoutes, 'voice.polish', MASTER, body, deps)
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(StudioRpcError)
        expect(readRpcErrorFields(caught).code).toBe('invalid_request')
      }
      await expect(
        callRoute(voicePolishRoutes, 'voice.cancelPolish', MASTER, {}, deps)
      ).rejects.toMatchObject({ code: 'invalid_request' })
      expect(
        await callRoute(
          voicePolishRoutes,
          'voice.cancelPolish',
          MASTER,
          { request_id: 'none' },
          deps
        )
      ).toEqual({ cancelled: false })

      // Inactive polish resolves to raw text rather than throwing.
      expect(
        await callRoute(
          voicePolishRoutes,
          'voice.polish',
          MASTER,
          { request_id: 'r-1', text: '你好' },
          deps
        )
      ).toMatchObject({ request_id: 'r-1', text: '你好', polished: false, reason: 'inactive' })
    } finally {
      db.close()
    }
  })

  it('llm.testConnection never forwards the stored key to a different draft endpoint', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const seen: IncomingHttpHeaders[] = []
    const startProbeServer = async (): Promise<string> => {
      const server = createServer((req, res) => {
        seen.push(req.headers)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: '' } }] }))
      })
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      return `http://127.0.0.1:${port}/v1`
    }
    const storedUrl = await startProbeServer()
    const otherUrl = await startProbeServer()

    const db = new StudioDb(':memory:')
    const deps = createDeps(db)
    try {
      // Stored key belongs to the first loopback endpoint; testing the same endpoint reuses it.
      await callRoute(
        llmRoutes,
        'llm.updateConfig',
        MASTER,
        { base_url: storedUrl, model: 'local-model', api_key: SECRET },
        deps
      )
      const same = (await callRoute(llmRoutes, 'llm.testConnection', MASTER, {}, deps)) as {
        ok: boolean
      }
      expect(same.ok).toBe(true)
      expect(seen.at(-1)?.authorization).toBe(`Bearer ${SECRET}`)

      // Drafting a different endpoint while omitting api_key withholds the stored key.
      await callRoute(llmRoutes, 'llm.testConnection', MASTER, { base_url: otherUrl }, deps)
      expect(seen.at(-1)?.authorization).toBeUndefined()
      expect(seen).toHaveLength(2)
    } finally {
      db.close()
    }
  })
})
