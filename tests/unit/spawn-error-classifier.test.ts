import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  classifySpawnError,
  createDisconnectMonitor,
  isMidResponseDisconnect,
} from '../../src/kernel/spawn-error-classifier.ts'

describe('classifySpawnError', () => {
  it('classifies loopback ECONNREFUSED across IPv4, localhost, and IPv6 as non-retryable local_service', () => {
    const samples = [
      'Error: connect ECONNREFUSED 127.0.0.1:7890',
      'connect ECONNREFUSED 127.0.0.2:8080',
      'FetchError: request to http://localhost:11434/v1 failed, reason: connect ECONNREFUSED ::1:11434',
      'Error: connect ECONNREFUSED [::1]:8080',
      'Connection refused (os error 111) connecting to http://localhost:9000',
    ]
    for (const sample of samples) {
      const result = classifySpawnError(new Error(sample))
      expect(result.kind).toBe('local_service')
      expect(result.retryable).toBe(false)
      expect(result.recoveryHint).toContain('local daemon or proxy')
    }
  })

  it('unwraps fetch failed causes so loopback refusal is not masked as transient', () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3128'), {
      code: 'ECONNREFUSED',
    })
    const err = new TypeError('fetch failed', { cause })
    const result = classifySpawnError(err)
    expect(result.kind).toBe('local_service')
    expect(result.retryable).toBe(false)
    expect(result.message).toBe('fetch failed')
  })

  it('classifies bare ECONNREFUSED, local unix sockets, and named pipes as local_service', () => {
    const samples = [
      Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }),
      new Error('connect ENOENT /var/run/docker.sock'),
      new Error('spawn ENOENT: no such file or directory, connect /tmp/daemon.sock'),
      new Error('connect EACCES /var/run/agent.sock'),
      new Error('connect ENOENT \\\\.\\pipe\\local-cli-daemon'),
    ]
    for (const sample of samples) {
      expect(classifySpawnError(sample).kind).toBe('local_service')
      expect(classifySpawnError(sample).retryable).toBe(false)
    }
  })

  it('classifies generic daemon unavailable and lease failures as non-retryable local_service', () => {
    const samples = [
      'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
      'error during connect: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.24/containers/json": daemon unavailable',
      'local daemon is not running',
      'failed to acquire daemon lease: lease unavailable',
      'session lease expired while acquiring local service',
      'local proxy unavailable: connection reset before handshake',
    ]
    for (const sample of samples) {
      const result = classifySpawnError(sample)
      expect(result.kind).toBe('local_service')
      expect(result.retryable).toBe(false)
      expect(result.recoveryHint).toBeTruthy()
    }
  })

  it('treats explicit non-loopback remote ECONNREFUSED as retryable transient network failure', () => {
    const result = classifySpawnError(new Error('connect ECONNREFUSED 203.0.113.10:443'))
    expect(result.kind).toBe('transient')
    expect(result.retryable).toBe(true)
  })

  it('classifies explicit 404 model_not_found as non-retryable model_or_config', () => {
    const samples = [
      'HTTP 404: {"error":{"code":"model_not_found","message":"model does not exist"}}',
      { status: 404, message: '404 model_not_found: custom-gateway-model' },
      { statusCode: 404, code: 'model_not_found', message: 'No such model' },
      'API Error 404: The model `missing-model-1217` does not exist',
    ]
    for (const sample of samples) {
      const result = classifySpawnError(sample)
      expect(result.kind).toBe('model_or_config')
      expect(result.retryable).toBe(false)
      expect(result.recoveryHint).toContain('model ID')
    }
  })

  it('classifies model/parameter/auth configuration failures as non-retryable model_or_config', () => {
    const samples = [
      'error: unknown model "bad-model"',
      'Unsupported parameter: temperature is not supported with this model',
      'invalid_request_error: max_tokens must be positive',
      'error: unrecognized arguments: --bad-flag',
      'error: unknown option --bogus',
      '401 Unauthorized: invalid_api_key',
      { status: 401, message: 'Unauthorized' },
      { status: 400, message: 'Bad Request' },
    ]
    for (const sample of samples) {
      expect(classifySpawnError(sample).kind).toBe('model_or_config')
      expect(classifySpawnError(sample).retryable).toBe(false)
    }
  })

  it('does not treat a bare 404 from an incomplete /v1/models endpoint as model_or_config', () => {
    const result = classifySpawnError({ status: 404, message: '404 page not found: /v1/models' })
    expect(result.kind).toBe('unknown')
    expect(result.retryable).toBe(false)
  })

  it('classifies mid-response disconnects and upstream 5xx/429/timeouts as retryable transient', () => {
    const samples = [
      'API Error: Connection lost mid-response',
      'Error: read ECONNRESET',
      'Error: socket hang up',
      'HTTP 502 Bad Gateway',
      '503 Service Unavailable',
      'overloaded_error: The service is temporarily unavailable',
      '429 rate_limit_exceeded',
      { status: 503, message: 'upstream unavailable' },
      'request ETIMEDOUT',
      'TypeError: fetch failed',
    ]
    for (const sample of samples) {
      const result = classifySpawnError(sample)
      expect(result.kind).toBe('transient')
      expect(result.retryable).toBe(true)
      expect(result.recoveryHint).toContain('existing session')
    }
  })

  it('falls back to unknown for unrecognized errors and strips ANSI from message', () => {
    expect(classifySpawnError('\u001b[31mposix_spawnp failed\u001b[0m')).toEqual({
      kind: 'unknown',
      retryable: false,
      message: 'posix_spawnp failed',
    })
    expect(classifySpawnError(null)).toEqual({
      kind: 'unknown',
      retryable: false,
      message: 'Unknown spawn error',
    })
    expect(classifySpawnError(undefined).kind).toBe('unknown')
    expect(classifySpawnError({ reason: 'other' }).kind).toBe('unknown')
  })
})

describe('isMidResponseDisconnect', () => {
  it('matches generic mid-response disconnects with ANSI wrappers, prefixes, and soft wraps', () => {
    const samples = [
      'Connection lost mid-response',
      '\u001b[31mAPI Error:\u001b[0m Connection lost mid-response.',
      '⎿  API Error: Connection lost\r\n  mid-response',
      'API Error: read ECONNRESET',
      'Error: socket hang up',
      'TypeError: terminated (other side closed)',
      'httpx.RemoteProtocolError: Server disconnected without sending a response.',
      'stream disconnected while receiving chunks',
    ]
    for (const sample of samples) {
      expect(isMidResponseDisconnect(sample)).toBe(true)
    }
  })

  it('ignores startup connection refusals, model errors, and normal conversation text', () => {
    const samples = [
      '',
      'connect ECONNREFUSED 127.0.0.1:8080',
      '404 model_not_found',
      'I will check the database connection configuration next.',
      'Successfully connected to the stream.',
    ]
    for (const sample of samples) {
      expect(isMidResponseDisconnect(sample)).toBe(false)
    }
  })
})

describe('createDisconnectMonitor', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stays idle on normal output and triggers once ANSI-wrapped disconnect is seen', () => {
    const monitor = createDisconnectMonitor()
    expect(monitor.shouldRecoverOnIdle()).toBe(false)

    monitor.noteOutput('⏺ Running tests...\r\n')
    expect(monitor.shouldRecoverOnIdle()).toBe(false)

    monitor.noteOutput('\u001b[31mAPI Error:\u001b[0m Connection lost mid-response\r\n')
    expect(monitor.shouldRecoverOnIdle()).toBe(true)
    expect(monitor.shouldRecoverOnIdle()).toBe(true)
  })

  it('detects a disconnect message split across multiple PTY chunks', () => {
    const monitor = createDisconnectMonitor()
    monitor.noteOutput('some prior output\r\n\u001b[2mAPI Error:\u001b[0m Connection ')
    expect(monitor.shouldRecoverOnIdle()).toBe(false)
    monitor.noteOutput('lost mid-')
    expect(monitor.shouldRecoverOnIdle()).toBe(false)
    monitor.noteOutput('response\u001b[K\r\n')
    expect(monitor.shouldRecoverOnIdle()).toBe(true)
  })

  it('expires stale disconnects after windowMs and ignores unrelated chatter extension', () => {
    const monitor = createDisconnectMonitor()
    monitor.noteOutput('Connection lost mid-response')
    vi.advanceTimersByTime(15_000)
    monitor.noteOutput('idle cursor redraw\r\n')
    vi.advanceTimersByTime(15_000)
    expect(monitor.shouldRecoverOnIdle()).toBe(true)

    vi.advanceTimersByTime(1)
    expect(monitor.shouldRecoverOnIdle()).toBe(false)
  })

  it('markRecovering consumes the pending disconnect and enforces cooldown against restart loops', () => {
    const monitor = createDisconnectMonitor()
    monitor.noteOutput('Connection lost mid-response')
    expect(monitor.shouldRecoverOnIdle()).toBe(true)

    monitor.markRecovering()
    expect(monitor.shouldRecoverOnIdle()).toBe(false)

    vi.advanceTimersByTime(2_000)
    monitor.noteOutput('Connection lost mid-response')
    expect(monitor.shouldRecoverOnIdle()).toBe(false)

    vi.advanceTimersByTime(29_000)
    expect(monitor.shouldRecoverOnIdle()).toBe(false)
  })

  it('allows a fresh recovery once cooldownMs has elapsed within a custom longer window', () => {
    let clock = 0
    const monitor = createDisconnectMonitor({
      windowMs: 120_000,
      cooldownMs: 60_000,
      now: () => clock,
    })
    monitor.noteOutput('Connection lost mid-response')
    monitor.markRecovering()

    clock = 1_000
    monitor.noteOutput('Connection lost mid-response')
    clock = 60_000
    expect(monitor.shouldRecoverOnIdle()).toBe(false)

    clock = 60_001
    expect(monitor.shouldRecoverOnIdle()).toBe(true)
    monitor.markRecovering()
    expect(monitor.shouldRecoverOnIdle()).toBe(false)
  })

  it('shares cooldown across monitor instances via recoveryState while default instances stay isolated', () => {
    const recoveryState = { lastRecoveringAt: null }
    const first = createDisconnectMonitor({ recoveryState })
    first.noteOutput('Connection lost mid-response')
    first.markRecovering()

    vi.advanceTimersByTime(800)
    const second = createDisconnectMonitor({ recoveryState })
    second.noteOutput('Connection lost mid-response')
    expect(second.shouldRecoverOnIdle()).toBe(false)
    expect(recoveryState.lastRecoveringAt).not.toBeNull()

    const isolated = createDisconnectMonitor()
    isolated.noteOutput('Connection lost mid-response')
    expect(isolated.shouldRecoverOnIdle()).toBe(true)
  })
})
