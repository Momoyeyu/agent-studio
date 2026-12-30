// Test-only loopback OpenAI-compatible SSE mock + real kernel VoicePolishService + renderer
// runVoicePolish runner. Binds 127.0.0.1 only (ephemeral port 0); never contacts external hosts,
// never reads/writes real provider credentials, and never logs request bodies or auth headers.

import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const watchdog = setTimeout(() => {
  process.stderr.write('polish-harness watchdog timeout\n')
  process.exit(3)
}, 45_000)
watchdog.unref()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const DUMMY_KEY = 'loopback-dummy-key-marker-d7-not-a-real-secret'

const readStdin = () =>
  new Promise((resolve, reject) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      data += chunk
    })
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', reject)
  })

const readBodyJson = (req) =>
  new Promise((resolve) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })

async function serveSse(res, plan, state) {
  state.servedFinishReasons.push(plan.finishReason || null)
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  if (plan.initialDelayMs) await sleep(plan.initialDelayMs)
  for (const chunk of plan.chunks || []) {
    if (res.destroyed || res.writableEnded) return
    const payload = JSON.stringify({ choices: [{ delta: { content: chunk } }] })
    res.write(`data: ${payload}\n\n`)
    if (plan.chunkDelayMs) await sleep(plan.chunkDelayMs)
  }
  if (res.destroyed || res.writableEnded) return
  if (plan.finishReason) {
    const tail = JSON.stringify({ choices: [{ delta: {}, finish_reason: plan.finishReason }] })
    res.write(`data: ${tail}\n\n`)
  }
  if (plan.done !== false) res.write('data: [DONE]\n\n')
  res.end()
}

async function handleRequest(req, res, state) {
  state.pendingHandlers += 1
  try {
    const body = await readBodyJson(req)
    const plan = state.queue.shift() || {
      kind: 'status',
      status: 500,
      body: { error: { message: 'mock queue exhausted' } },
    }
    state.requestsMeta.push({
      urlPath: req.url || '',
      hasTemperature: Object.hasOwn(body, 'temperature'),
      temperature: body.temperature ?? null,
      stream: body.stream ?? null,
      maxTokens: body.max_tokens ?? null,
    })
    if (plan.kind === 'sse') {
      await serveSse(res, plan, state)
      return
    }
    if (plan.kind === 'json') {
      state.servedFinishReasons.push(plan.finishReason || null)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(plan.body))
      return
    }
    res.writeHead(plan.status || 500, { 'content-type': 'application/json' })
    res.end(JSON.stringify(plan.body || {}))
  } catch {
    if (!res.writableEnded) res.end()
  } finally {
    state.pendingHandlers -= 1
  }
}

const startServer = (state) =>
  new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      req.on('error', () => {})
      res.on('error', () => {})
      handleRequest(req, res, state)
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })

async function main() {
  const srcRoot = process.argv[2]
  const input = JSON.parse(await readStdin())
  const { VoicePolishService } = await import(
    pathToFileURL(path.join(srcRoot, 'kernel', 'voice-polish', 'voice-polish-service.ts')).href
  )
  const { runVoicePolish } = await import(
    pathToFileURL(
      path.join(srcRoot, 'renderer', 'src', 'components', 'chat', 'voice-polish-runner.ts')
    ).href
  )

  const state = {
    queue: [],
    requestsMeta: [],
    servedFinishReasons: [],
    pendingHandlers: 0,
    polishEnabled: true,
    llmConfig: null,
  }
  const fakeDb = {
    prepare: () => ({
      get: (key) => {
        if (key === 'voice') {
          return { value: JSON.stringify({ polish_enabled: state.polishEnabled }) }
        }
        if (key === 'llm_provider') {
          return { value: JSON.stringify(state.llmConfig) }
        }
        return undefined
      },
    }),
  }

  const server = await startServer(state)
  const addr = server.address()
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`
  const outCases = []

  for (const [index, testCase] of input.cases.entries()) {
    state.llmConfig = {
      base_url: baseUrl,
      model: 'loopback-model',
      api_key: DUMMY_KEY,
    }
    state.polishEnabled = testCase.polishEnabled !== false
    const savedPlans = testCase.responses.map((plan) => ({ ...plan }))
    const service = new VoicePolishService({ db: fakeDb })

    const resetTelemetry = () => {
      state.queue = savedPlans.map((plan) => ({ ...plan }))
      state.requestsMeta = []
      state.servedFinishReasons = []
    }

    resetTelemetry()
    const rpcResult = await service.run({
      request_id: `mock-direct-${index}`,
      text: testCase.text,
    })
    const directExec = summarizeExec(state)

    resetTelemetry()
    const runnerService = new VoicePolishService({ db: fakeDb })
    let polishCalls = 0
    let runnerText = rpcResult.text
    let runnerRejected = false
    let runnerWallMs = 0
    if (testCase.runRunner !== false) {
      const runnerStart = Date.now()
      try {
        const outcome = await runVoicePolish(testCase.text, {
          isPolishActive: async () => testCase.runnerPolishActive !== false,
          polish: async (reqInput) => {
            polishCalls += 1
            return runnerService.run(reqInput)
          },
          cancelPolish: async (requestId) => runnerService.cancel(requestId),
        }).promise
        runnerText = outcome.text
      } catch {
        runnerRejected = true
      }
      runnerWallMs = Date.now() - runnerStart
    }
    const runnerExec = summarizeExec(state)

    service.dispose()
    runnerService.dispose()

    outCases.push({
      id: testCase.id,
      runnerRan: testCase.runRunner !== false,
      direct: {
        text: rpcResult.text,
        polished: rpcResult.polished,
        reason: rpcResult.reason ?? null,
        elapsedMs: rpcResult.elapsed_ms,
      },
      runnerText,
      runnerRejected,
      runnerWallMs,
      runnerPolishCalls: polishCalls,
      directExec,
      runnerExec,
    })
  }

  for (let waited = 0; state.pendingHandlers > 0 && waited < 8_000; waited += 20) {
    await sleep(20)
  }
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))

  process.stdout.write(
    JSON.stringify({ boundAddress: addr.address, dummyKeyMarker: DUMMY_KEY, cases: outCases }) + '\n'
  )
}

function summarizeExec(state) {
  return {
    requestCount: state.requestsMeta.length,
    temperatureFieldsPresent: state.requestsMeta.map((r) => r.hasTemperature),
    servedFinishReasons: [...state.servedFinishReasons],
    paths: state.requestsMeta.map((r) => r.urlPath),
  }
}

main().catch((err) => {
  process.stderr.write(`polish-harness failed: ${(err && err.stack) || err}\n`)
  process.exit(1)
})
