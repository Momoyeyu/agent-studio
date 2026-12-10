import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { sanitizeStaleLoopbackProxyEnv } from '../../src/kernel/paths.ts'

const servers: Server[] = []

const listenLoopback = (host = '127.0.0.1'): Promise<{ server: Server; port: number }> =>
  new Promise((resolveListen, rejectListen) => {
    const server = createServer((socket) => socket.end())
    server.once('error', rejectListen)
    server.listen(0, host, () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        rejectListen(new Error('Expected TCP address'))
        return
      }
      servers.push(server)
      resolveListen({ server, port: address.port })
    })
  })

const reserveClosedPort = async (): Promise<number> => {
  const { server, port } = await listenLoopback()
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  return port
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    if (server.listening) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }
})

describe('sanitizeStaleLoopbackProxyEnv', () => {
  it('strips uppercase and lowercase HTTP_PROXY/HTTPS_PROXY/ALL_PROXY pointing to closed loopback ports', async () => {
    const p1 = await reserveClosedPort()
    const p2 = await reserveClosedPort()
    const env = {
      HTTP_PROXY: `http://127.0.0.1:${p1}`,
      https_proxy: `http://localhost:${p2}`,
      ALL_PROXY: `socks5://127.0.0.1:${p1}`,
      NO_PROXY: 'localhost,127.0.0.1',
      PATH: '/usr/bin',
    }
    const cleaned = await sanitizeStaleLoopbackProxyEnv(env)
    expect(cleaned.HTTP_PROXY).toBeUndefined()
    expect(cleaned.https_proxy).toBeUndefined()
    expect(cleaned.ALL_PROXY).toBeUndefined()
    expect(cleaned.NO_PROXY).toBe('localhost,127.0.0.1')
    expect(cleaned.PATH).toBe('/usr/bin')
    expect(env.HTTP_PROXY).toBe(`http://127.0.0.1:${p1}`)
  })

  it('strips unreachable IPv6 loopback ([::1]) and 127.x.y.z loopback proxies', async () => {
    const p1 = await reserveClosedPort()
    const p2 = await reserveClosedPort()
    const cleaned = await sanitizeStaleLoopbackProxyEnv({
      http_proxy: `http://[::1]:${p1}`,
      HTTPS_PROXY: `http://127.0.0.2:${p2}`,
    })
    expect(cleaned.http_proxy).toBeUndefined()
    expect(cleaned.HTTPS_PROXY).toBeUndefined()
  })

  it('strips bare host:port loopback values without an explicit URL scheme', async () => {
    const port = await reserveClosedPort()
    const cleaned = await sanitizeStaleLoopbackProxyEnv({
      ALL_PROXY: `127.0.0.1:${port}`,
    })
    expect(cleaned.ALL_PROXY).toBeUndefined()
  })

  it('preserves loopback proxies whose local TCP server port is actively listening', async () => {
    const { port } = await listenLoopback()
    const cleaned = await sanitizeStaleLoopbackProxyEnv({
      HTTP_PROXY: `http://127.0.0.1:${port}`,
      https_proxy: `http://localhost:${port}`,
      all_proxy: `socks5://127.0.0.1:${port}`,
    })
    expect(cleaned.HTTP_PROXY).toBe(`http://127.0.0.1:${port}`)
    expect(cleaned.https_proxy).toBe(`http://localhost:${port}`)
    expect(cleaned.all_proxy).toBe(`socks5://127.0.0.1:${port}`)
  })

  it('preserves external non-loopback proxies and malformed proxy strings untouched', async () => {
    const env = {
      HTTP_PROXY: 'http://proxy.corp.example:8080',
      https_proxy: 'http://10.0.0.5:3128',
      ALL_PROXY: 'not a valid url',
      http_proxy: '',
    }
    const cleaned = await sanitizeStaleLoopbackProxyEnv(env)
    expect(cleaned).toEqual(env)
  })

  it('preserves unreachable loopback proxies when explicitly configured via preset.env (explicitKeys)', async () => {
    const port = await reserveClosedPort()
    const cleaned = await sanitizeStaleLoopbackProxyEnv(
      {
        HTTP_PROXY: `http://127.0.0.1:${port}`,
        https_proxy: `http://127.0.0.1:${port}`,
      },
      new Set(['http_proxy', 'HTTPS_PROXY'])
    )
    expect(cleaned.HTTP_PROXY).toBe(`http://127.0.0.1:${port}`)
    expect(cleaned.https_proxy).toBe(`http://127.0.0.1:${port}`)
  })

  it('leaves out-of-range loopback ports (0, >65535, non-numeric) untouched', async () => {
    const env = {
      HTTP_PROXY: 'http://127.0.0.1:0',
      HTTPS_PROXY: 'http://127.0.0.1:65536',
      ALL_PROXY: 'http://localhost:notaport',
    }
    const cleaned = await sanitizeStaleLoopbackProxyEnv(env)
    expect(cleaned).toEqual(env)
  })

  it('caches loopback reachability probes briefly to avoid repeated TCP dials under 30+ node spawns', async () => {
    const port = await reserveClosedPort()
    const env = { HTTP_PROXY: `http://127.0.0.1:${port}` }
    const first = await sanitizeStaleLoopbackProxyEnv(env)
    expect(first.HTTP_PROXY).toBeUndefined()
    const second = await sanitizeStaleLoopbackProxyEnv(env)
    expect(second.HTTP_PROXY).toBeUndefined()
  })
})
