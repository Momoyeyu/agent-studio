import { type IncomingHttpHeaders, request } from 'node:http'
import { connect } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { StudioDb } from '../../src/kernel/db.ts'
import type { PtyManager } from '../../src/kernel/pty-manager.ts'
import { type ControlServerHandle, startControlServer } from '../../src/kernel/server.ts'
import { StudioService } from '../../src/kernel/service.ts'

const ALLOWED_ORIGINS = ['tauri://localhost', 'http://tauri.localhost', 'http://localhost:5173']
const DISALLOWED_ORIGINS = [
  'http://evil.example',
  'null',
  'https://tauri.localhost',
  'http://tauri.localhost.evil.com',
  'tauri://localhost:5173',
  'TAURI://localhost',
  'http://tauri.localhost/',
  'http://localhost:5173/',
  'http://localhost:5173.evil.com',
  'tauri://localhost/',
  'http://localhost:5174',
]
const MASTER_TOKEN = 'test-master-token'

interface HttpResult {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

const httpRequest = (
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<HttpResult> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      )
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })

const rawUpgradeResponse = (
  port: number,
  originHeader: string | null,
  token = MASTER_TOKEN
): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    let data = ''
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`raw upgrade timed out with ${JSON.stringify(data)}`))
    }, 3000)
    const finish = (value: string) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }
    socket.on('connect', () => {
      const lines = [
        `GET /ws?token=${token} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
      ]
      if (originHeader !== null) lines.push(`Origin: ${originHeader}`)
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    })
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8')
      if (data.includes('\r\n\r\n')) finish(data)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      if (data) resolve(data)
      else reject(new Error('raw upgrade closed without a response'))
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      if (data) resolve(data)
      else reject(error)
    })
  })

const openWs = (url: string, options?: { origin?: string }): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options)
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      reject(new Error(`unexpected response ${res.statusCode}`))
    })
  })

const closeWs = (ws: WebSocket): Promise<void> =>
  new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve()
      return
    }
    ws.once('close', () => resolve())
    ws.close()
  })

const expectWsRejected = (url: string, options?: { origin?: string }): Promise<void> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options)
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('expected websocket rejection but connection stayed open'))
    }, 3000)
    ws.once('open', () => {
      clearTimeout(timer)
      ws.terminate()
      reject(new Error('expected websocket rejection but connection opened'))
    })
    ws.once('error', () => {
      clearTimeout(timer)
      resolve()
    })
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer)
      res.resume()
      reject(new Error(`expected socket rejection but got HTTP ${res.statusCode}`))
    })
  })

describe('control server origin allowlist and CORS', () => {
  let db: StudioDb
  let server: ControlServerHandle

  beforeAll(async () => {
    db = new StudioDb(':memory:')
    const pty = {
      clearFocusedNode: () => undefined,
      setFocusedNodes: () => undefined,
    } as unknown as PtyManager
    const service = new StudioService(db, pty, {
      projects: () => undefined,
      tasks: () => undefined,
      nodes: () => undefined,
      presets: () => undefined,
    })
    server = await startControlServer({ service, masterToken: MASTER_TOKEN, port: 0 })
  })

  afterAll(async () => {
    await server.close()
    db.close()
  })

  describe('HTTP CORS headers', () => {
    it.each(ALLOWED_ORIGINS)('POST 200 echoes %s with Vary: Origin', async (origin) => {
      const res = await httpRequest(
        server.port,
        'POST',
        '/rpc/settings.get',
        {
          origin,
          authorization: `Bearer ${MASTER_TOKEN}`,
          'content-type': 'application/json',
        },
        '{}'
      )
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body)).toMatchObject({ ok: true })
      expect(res.headers['access-control-allow-origin']).toBe(origin)
      expect(res.headers.vary).toBe('Origin')
      expect(res.headers['access-control-allow-credentials']).toBeUndefined()
    })

    it.each(ALLOWED_ORIGINS)('error responses keep CORS headers for %s', async (origin) => {
      const unauthorized = await httpRequest(
        server.port,
        'POST',
        '/rpc/settings.get',
        { origin, 'content-type': 'application/json' },
        '{}'
      )
      expect(unauthorized.status).toBe(401)
      expect(unauthorized.headers['access-control-allow-origin']).toBe(origin)
      expect(unauthorized.headers.vary).toBe('Origin')

      const wrongToken = await httpRequest(
        server.port,
        'POST',
        '/rpc/settings.get',
        {
          origin,
          authorization: 'Bearer wrong-token',
          'content-type': 'application/json',
        },
        '{}'
      )
      expect(wrongToken.status).toBe(401)
      expect(wrongToken.headers['access-control-allow-origin']).toBe(origin)
      expect(wrongToken.headers.vary).toBe('Origin')

      const notFound = await httpRequest(
        server.port,
        'POST',
        '/unknown',
        { origin, authorization: `Bearer ${MASTER_TOKEN}` },
        '{}'
      )
      expect(notFound.status).toBe(404)
      expect(notFound.headers['access-control-allow-origin']).toBe(origin)
      expect(notFound.headers.vary).toBe('Origin')

      const badRequest = await httpRequest(
        server.port,
        'POST',
        '/rpc/settings.get',
        {
          origin,
          authorization: `Bearer ${MASTER_TOKEN}`,
          'content-type': 'application/json',
        },
        '{bad-json'
      )
      expect(badRequest.status).toBe(400)
      expect(badRequest.headers['access-control-allow-origin']).toBe(origin)
      expect(badRequest.headers.vary).toBe('Origin')
    })

    it('omits all CORS headers when Origin is missing', async () => {
      const res = await httpRequest(
        server.port,
        'POST',
        '/rpc/settings.get',
        { authorization: `Bearer ${MASTER_TOKEN}`, 'content-type': 'application/json' },
        '{}'
      )
      expect(res.status).toBe(200)
      expect(res.headers['access-control-allow-origin']).toBeUndefined()
      expect(res.headers.vary).toBeUndefined()
      expect(res.headers['access-control-allow-methods']).toBeUndefined()
      expect(res.headers['access-control-allow-headers']).toBeUndefined()

      const unauthorized = await httpRequest(
        server.port,
        'POST',
        '/rpc/settings.get',
        { 'content-type': 'application/json' },
        '{}'
      )
      expect(unauthorized.status).toBe(401)
      expect(unauthorized.headers['access-control-allow-origin']).toBeUndefined()
      const empty = await httpRequest(
        server.port,
        'POST',
        '/rpc/settings.get',
        { origin: '', authorization: `Bearer ${MASTER_TOKEN}` },
        '{}'
      )
      expect(empty.status).toBe(200)
      expect(empty.headers['access-control-allow-origin']).toBeUndefined()
    })

    it.each(
      DISALLOWED_ORIGINS
    )('omits all CORS headers for disallowed Origin %s', async (origin) => {
      const res = await httpRequest(
        server.port,
        'POST',
        '/rpc/settings.get',
        {
          origin,
          authorization: `Bearer ${MASTER_TOKEN}`,
          'content-type': 'application/json',
        },
        '{}'
      )
      expect(res.status).toBe(200)
      expect(res.headers['access-control-allow-origin']).toBeUndefined()
      expect(res.headers.vary).toBeUndefined()
      expect(res.headers['access-control-allow-methods']).toBeUndefined()
      expect(res.headers['access-control-allow-headers']).toBeUndefined()
      const denied = await httpRequest(server.port, 'POST', '/rpc/settings.get', { origin })
      expect(denied.status).toBe(401)
      expect(denied.headers['access-control-allow-origin']).toBeUndefined()
    })
  })

  describe('HTTP OPTIONS preflight', () => {
    it.each(ALLOWED_ORIGINS)('returns 204 with exact CORS headers for %s', async (origin) => {
      const res = await httpRequest(server.port, 'OPTIONS', '/rpc/settings.get', {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      })
      expect(res.status).toBe(204)
      expect(res.body).toBe('')
      expect(res.headers['access-control-allow-origin']).toBe(origin)
      expect(res.headers.vary).toBe('Origin')
      expect(res.headers['access-control-allow-methods']).toBe('POST, OPTIONS')
      expect(res.headers['access-control-allow-headers']).toBe('authorization, content-type')
    })

    it('returns 404 for OPTIONS without Origin', async () => {
      const res = await httpRequest(server.port, 'OPTIONS', '/rpc/settings.get')
      expect(res.status).toBe(404)
      expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'Not found' })
      expect(res.headers['access-control-allow-origin']).toBeUndefined()
      expect(res.headers.vary).toBeUndefined()
      expect(res.headers['access-control-allow-methods']).toBeUndefined()
      expect(res.headers['access-control-allow-headers']).toBeUndefined()
    })

    it.each(
      DISALLOWED_ORIGINS
    )('returns 404 for OPTIONS with disallowed Origin %s', async (origin) => {
      const res = await httpRequest(server.port, 'OPTIONS', '/rpc/settings.get', { origin })
      expect(res.status).toBe(404)
      expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'Not found' })
      expect(res.headers['access-control-allow-origin']).toBeUndefined()
      expect(res.headers.vary).toBeUndefined()
      expect(res.headers['access-control-allow-methods']).toBeUndefined()
      expect(res.headers['access-control-allow-headers']).toBeUndefined()
    })

    it('keeps other non-POST methods as 404 and preflights any allowed path', async () => {
      for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
        const res = await httpRequest(server.port, method, '/rpc/settings.get', {
          origin: ALLOWED_ORIGINS[0] ?? '',
        })
        expect(res.status).toBe(404)
        expect(res.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGINS[0])
        expect(res.headers.vary).toBe('Origin')
      }
      const unknown = await httpRequest(server.port, 'OPTIONS', '/unknown', {
        origin: ALLOWED_ORIGINS[0] ?? '',
      })
      expect(unknown.status).toBe(204)
      expect(unknown.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGINS[0])
    })
  })

  describe('WebSocket Origin allowlist', () => {
    const wsUrl = () => `${server.url.replace(/^http/, 'ws')}/ws?token=${MASTER_TOKEN}`

    it('accepts WebSocket handshake without Origin (CLI/Electron client)', async () => {
      const ws = await openWs(wsUrl())
      expect(ws.readyState).toBe(WebSocket.OPEN)
      await closeWs(ws)
    })

    it.each(ALLOWED_ORIGINS)('accepts WebSocket handshake from %s', async (origin) => {
      const ws = await openWs(wsUrl(), { origin })
      expect(ws.readyState).toBe(WebSocket.OPEN)
      await closeWs(ws)
    })

    it('accepts raw WebSocket handshake with empty Origin header', async () => {
      const response = await rawUpgradeResponse(server.port, '')
      expect(response.startsWith('HTTP/1.1 101 ')).toBe(true)
    })

    it('still rejects a bad token with allowed Origin, and missing token without Origin', async () => {
      await expectWsRejected(`${server.url.replace(/^http/, 'ws')}/ws?token=wrong-token`, {
        origin: ALLOWED_ORIGINS[0],
      })
      await expectWsRejected(`${server.url.replace(/^http/, 'ws')}/ws`)
    })

    it.each(DISALLOWED_ORIGINS)('rejects WebSocket handshake from %s with 403', async (origin) => {
      const response = await rawUpgradeResponse(server.port, origin)
      expect(response.startsWith('HTTP/1.1 403 Forbidden\r\n')).toBe(true)
      expect(response.toLowerCase()).toContain('\r\nconnection: close\r\n')
      expect(response.toLowerCase()).toContain('\r\ncontent-length: 0\r\n')
      expect(response).not.toContain('101 Switching Protocols')
    })

    it('returns 403 for disallowed Origin before checking auth', async () => {
      const response = await rawUpgradeResponse(server.port, 'http://evil.example', 'wrong-token')
      expect(response.startsWith('HTTP/1.1 403 Forbidden\r\n')).toBe(true)
    })
  })
})
