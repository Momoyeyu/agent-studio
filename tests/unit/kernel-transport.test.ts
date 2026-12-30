import { describe, expect, it, vi } from 'vitest'
import type { AgentStudioBridge } from '../../src/renderer/src/bridge/host-bridge.ts'
import { pickRecoverySettings } from '../../src/renderer/src/bridge/kernel-rpc-map.ts'
import {
  buildKernelWsUrl,
  createKernelTransport,
  KERNEL_WS_RECONNECT_MS,
  redactKernelToken,
  type WebSocketLike,
} from '../../src/renderer/src/bridge/kernel-transport.ts'
import type { MessageDeliveryResult, NodeInterruptResult } from '../../src/shared/types.ts'

const TOKEN = 'a'.repeat(64)
const BASE_URL = 'http://127.0.0.1:45678'

const jsonResponse = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = []
  readyState = 0
  sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    if (this.readyState !== 1) throw new Error('InvalidStateError')
    this.sent.push(data)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.onclose?.()
  }

  open() {
    this.readyState = 1
    this.onopen?.()
  }

  emit(payload: unknown) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) })
  }
}

const createHarness = (
  options: {
    responder?: (method: string, body: Record<string, unknown>) => unknown
    onUiSettingsChanged?: (settings: unknown) => void
    createWebSocket?: (url: string) => WebSocketLike
  } = {}
) => {
  FakeWebSocket.instances = []
  const requests: Array<{
    url: string
    init: RequestInit
    method: string
    body: Record<string, unknown>
  }> = []
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = decodeURIComponent(url.slice(`${BASE_URL}/rpc/`.length))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    requests.push({ url, init: init ?? {}, method, body })
    const result = options.responder ? options.responder(method, body) : { echoed: method }
    return jsonResponse(200, result === undefined ? { ok: true } : { ok: true, data: result })
  }) as unknown as typeof fetch
  let nextTimerId = 0
  const timers = new Map<number, { fn: () => void; ms: number }>()
  const transport = createKernelTransport({
    url: `${BASE_URL}/`,
    token: TOKEN,
    fetchFn,
    createWebSocket: options.createWebSocket ?? ((url) => new FakeWebSocket(url)),
    setTimeoutFn: (fn, ms) => {
      nextTimerId += 1
      timers.set(nextTimerId, { fn, ms })
      return nextTimerId
    },
    clearTimeoutFn: (handle) => {
      timers.delete(handle as number)
    },
    onUiSettingsChanged: options.onUiSettingsChanged,
  })
  const runNextTimer = () => {
    const first = timers.entries().next().value as
      | [number, { fn: () => void; ms: number }]
      | undefined
    if (!first) return null
    timers.delete(first[0])
    first[1].fn()
    return first[1].ms
  }
  return { transport, requests, fetchFn, timers, runNextTimer }
}

describe('kernel HTTP RPC mapping (78 methods)', () => {
  it('maps every HTTP member to its exact Kernel route and payload keys', async () => {
    const { transport, requests } = createHarness({ responder: () => ({ ok: true }) })
    const api = transport.api
    const cases: Array<[string, () => Promise<unknown>, string, Record<string, unknown>]> = [
      ['getSnapshot', () => api.getSnapshot(), 'snapshot', {}],
      [
        'createProject',
        () => api.createProject({ name: 'P', root_dir: '/synthetic' }),
        'project.create',
        { name: 'P', root_dir: '/synthetic' },
      ],
      [
        'renameProject',
        () => api.renameProject('p1', 'P2'),
        'project.rename',
        { id: 'p1', name: 'P2' },
      ],
      [
        'updateProject',
        () => api.updateProject({ id: 'p1', directories: [] }),
        'project.update',
        { id: 'p1', directories: [] },
      ],
      [
        'deleteProject',
        () => api.deleteProject('p1', true),
        'project.delete',
        { id: 'p1', delete_tasks: true },
      ],
      [
        'getProjectGitInfo',
        () => api.getProjectGitInfo('p1'),
        'project.gitInfo',
        { project_id: 'p1' },
      ],
      [
        'getDirGitInfo',
        () => api.getDirGitInfo('/synthetic'),
        'dir.gitInfo',
        { dir: '/synthetic' },
      ],
      ['inspectWorktrees', () => api.inspectWorktrees('t1'), 'worktree.inspect', { task_id: 't1' }],
      [
        'createTask',
        () => api.createTask({ name: 'T', cwd: '/synthetic/task' }),
        'task.create',
        { name: 'T', cwd: '/synthetic/task' },
      ],
      ['renameTask', () => api.renameTask('t1', 'T2'), 'task.rename', { id: 't1', name: 'T2' }],
      [
        'moveTask',
        () => api.moveTask({ id: 't1', project_id: null }),
        'task.move',
        { id: 't1', project_id: null },
      ],
      [
        'setTaskPinned',
        () => api.setTaskPinned({ id: 't1', pinned: true }),
        'task.setPinned',
        { id: 't1', pinned: true },
      ],
      [
        'setTaskArchived',
        () => api.setTaskArchived({ id: 't1', archived: true }),
        'task.setArchived',
        { id: 't1', archived: true },
      ],
      [
        'deleteTask',
        () => api.deleteTask('t1', true),
        'task.delete',
        { id: 't1', cleanup_worktrees: true },
      ],
      [
        'recruit',
        () => api.recruit({ task_id: 't1', name: 'W' }),
        'node.recruit',
        { task_id: 't1', name: 'W' },
      ],
      [
        'renameNode',
        () => api.renameNode('t1', 'n1', 'N'),
        'node.rename',
        { task_id: 't1', target: 'n1', name: 'N' },
      ],
      [
        'updateNodeSettings',
        () => api.updateNodeSettings({ task_id: 't1', target: 'n1', keep_awake: true }),
        'node.updateSettings',
        { task_id: 't1', target: 'n1', keep_awake: true },
      ],
      [
        'moveNode',
        () => api.moveNode('t1', 'n1', null),
        'node.move',
        { task_id: 't1', target: 'n1', parent: null },
      ],
      ['startNode', () => api.startNode('t1', 'n1'), 'node.start', { task_id: 't1', target: 'n1' }],
      [
        'restartNode',
        () => api.restartNode('t1', 'n1'),
        'node.restart',
        { task_id: 't1', target: 'n1' },
      ],
      [
        'deleteNode',
        () => api.deleteNode('t1', 'n1', false, true),
        'node.delete',
        { task_id: 't1', target: 'n1', recursive: false, cleanup_worktrees: true },
      ],
      [
        'setNodeSession',
        () => api.setNodeSession('t1', 'n1', null, true),
        'node.setSession',
        { task_id: 't1', target: 'n1', session_id: null, restart: true },
      ],
      [
        'releaseSessionConflict',
        () => api.releaseSessionConflict('t1', 'n1'),
        'node.releaseSessionConflict',
        { task_id: 't1', target: 'n1' },
      ],
      [
        'handoffNode',
        () => api.handoffNode({ task_id: 't1', target: 'n1', cwd: '/synthetic/next' }),
        'node.handoff',
        { task_id: 't1', target: 'n1', cwd: '/synthetic/next' },
      ],
      [
        'retryHandoff',
        () => api.retryHandoff('t1', 'n1'),
        'node.retryHandoff',
        { task_id: 't1', target: 'n1' },
      ],
      ['dismissHandoff', () => api.dismissHandoff('n1'), 'node.dismissHandoff', { node_id: 'n1' }],
      [
        'getSessionHistory',
        () => api.getSessionHistory({ task_id: 't1', target: 'n1', before_seq: 9, limit: 5 }),
        'node.sessionHistory',
        { task_id: 't1', target: 'n1', before_seq: 9, limit: 5 },
      ],
      [
        'getSessionSources',
        () => api.getSessionSources({ task_id: 't1', target: 'n1', segment_id: 'seg_1' }),
        'node.sessionSources',
        { task_id: 't1', target: 'n1', segment_id: 'seg_1' },
      ],
      [
        'returnHandoff',
        () => api.returnHandoff({ task_id: 't1', target: 'n1', segment_id: 'seg_1' }),
        'node.returnHandoff',
        { task_id: 't1', target: 'n1', segment_id: 'seg_1' },
      ],
      [
        'getNativeCommands',
        () => api.getNativeCommands({ task_id: 't1', target: 'n1', refresh: true }),
        'node.nativeCommands',
        { task_id: 't1', target: 'n1', refresh: true },
      ],
      [
        'sendNativeCommand',
        () =>
          api.sendNativeCommand({ task_id: 't1', target: 'n1', line: '/model x --reasoning=high' }),
        'node.nativeCommand',
        { task_id: 't1', target: 'n1', line: '/model x --reasoning=high' },
      ],
      [
        'dismissInteraction',
        () => api.dismissInteraction('n1'),
        'node.dismissInteraction',
        { node_id: 'n1' },
      ],
      [
        'markNodeRead',
        () => api.markNodeRead('t1', 'n1'),
        'node.markRead',
        { task_id: 't1', node_id: 'n1' },
      ],
      [
        'sendMessage',
        () => api.sendMessage({ task_id: 't1', targets: ['n1'], body: 'hi' }),
        'message.send',
        { task_id: 't1', targets: ['n1'], body: 'hi' },
      ],
      [
        'listUnconfirmedMessages',
        () => api.listUnconfirmedMessages({ nodeId: 'n1' }),
        'message.unconfirmed',
        { nodeId: 'n1' },
      ],
      ['resendMessage', () => api.resendMessage('m1'), 'message.resend', { messageId: 'm1' }],
      ['dismissMessage', () => api.dismissMessage('m1'), 'message.dismiss', { messageId: 'm1' }],
      [
        'steerQueuedMessage',
        () => api.steerQueuedMessage({ messageId: 'm1' }),
        'message.steerQueued',
        { messageId: 'm1' },
      ],
      [
        'interruptNode',
        () => api.interruptNode('t1', 'n1'),
        'node.interrupt',
        { task_id: 't1', target: 'n1' },
      ],
      [
        'sendModelCommand',
        () => api.sendModelCommand('t1', 'n1', 'provider/model'),
        'node.sendModelCommand',
        { task_id: 't1', node_id: 'n1', model: 'provider/model' },
      ],
      [
        'terminalResize',
        () => api.terminalResize('n1', 80, 24, false),
        'terminal.resize',
        { node_id: 'n1', cols: 80, rows: 24, settled: false },
      ],
      ['terminalHistory', () => api.terminalHistory('n1'), 'terminal.history', { node_id: 'n1' }],
      [
        'upsertPreset',
        () => api.upsertPreset({ id: 'x', display_name: 'X', command: 'x' }),
        'preset.upsert',
        { id: 'x', display_name: 'X', command: 'x' },
      ],
      ['deletePreset', () => api.deletePreset('x'), 'preset.delete', { id: 'x' }],
      ['listPresets', () => api.listPresets({ refresh: true }), 'preset.list', { refresh: true }],
      [
        'installPreset',
        () => api.installPreset('kimi', 'install'),
        'preset.install',
        { id: 'kimi', action: 'install' },
      ],
      ['listPresetInstalls', () => api.listPresetInstalls(), 'preset.installStatus', {}],
      ['listModels', () => api.listModels('claude'), 'preset.models', { id: 'claude' }],
      ['getSkillStatus', () => api.getSkillStatus(), 'skill.status', {}],
      ['installSkill', () => api.installSkill(), 'skill.install', {}],
      ['getSettings', () => api.getSettings(), 'settings.get', {}],
      [
        'updateSettings',
        () => api.updateSettings({ auto_sleep_idle_minutes: 5 }),
        'settings.update',
        { auto_sleep_idle_minutes: 5 },
      ],
      ['getUiSettings', () => api.getUiSettings(), 'uiSettings.get', {}],
      [
        'updateUiSettings',
        () => api.updateUiSettings({ dock_badge: false }),
        'uiSettings.update',
        { dock_badge: false },
      ],
      ['getNodeViews', () => api.getNodeViews(), 'nodeViews.get', {}],
      [
        'setNodeView',
        () => api.setNodeView('n1', 'chat'),
        'nodeViews.update',
        { node_id: 'n1', view: 'chat' },
      ],
      ['subscribeChat', () => api.subscribeChat('n1'), 'chat.subscribe', { node_id: 'n1' }],
      ['unsubscribeChat', () => api.unsubscribeChat('n1'), 'chat.unsubscribe', { node_id: 'n1' }],
      ['getChatHistory', () => api.getChatHistory('n1'), 'chat.history', { node_id: 'n1' }],
      [
        'syncChatDraft',
        () => api.syncChatDraft('n1', true),
        'chat.draftSync',
        { node_id: 'n1', has_draft: true },
      ],
      [
        'reconcileChatDrafts',
        () => api.reconcileChatDrafts(['n1']),
        'chat.draftReconcile',
        { node_ids: ['n1'] },
      ],
      [
        'getNodeDiffSummary',
        () => api.getNodeDiffSummary('n1'),
        'node.diffSummary',
        { node_id: 'n1' },
      ],
      [
        'getNodeDiffFile',
        () => api.getNodeDiffFile('n1', 'a.ts', 'base'),
        'node.diffFile',
        { node_id: 'n1', path: 'a.ts', mode: 'base' },
      ],
      ['listNodeFiles', () => api.listNodeFiles('n1'), 'node.listFiles', { node_id: 'n1' }],
      ['getRecoveryStatus', () => api.getRecoveryStatus(), 'recovery.status', {}],
      ['cancelRecovery', () => api.cancelRecovery(), 'recovery.cancel', {}],
      ['retryFailedRecovery', () => api.retryFailedRecovery(), 'recovery.retryFailed', {}],
      ['dismissRecovery', () => api.dismissRecovery(), 'recovery.dismiss', {}],
      ['listReports', () => api.listReports('t1'), 'report.list', { taskId: 't1' }],
      ['deleteReport', () => api.deleteReport('r1'), 'report.delete', { reportId: 'r1' }],
      ['markReportsRead', () => api.markReportsRead('t1'), 'report.markRead', { taskId: 't1' }],
      ['getLlmConfig', () => api.getLlmConfig(), 'llm.getConfig', {}],
      [
        'updateLlmConfig',
        () => api.updateLlmConfig({ base_url: 'http://127.0.0.1:11434/v1', api_key: null }),
        'llm.updateConfig',
        { base_url: 'http://127.0.0.1:11434/v1', api_key: null },
      ],
      [
        'testLlmConnection',
        () => api.testLlmConnection({ model: 'gpt-4o-mini' }),
        'llm.testConnection',
        { model: 'gpt-4o-mini' },
      ],
      ['getVoiceSettings', () => api.getVoiceSettings(), 'voice.getSettings', {}],
      [
        'updateVoiceSettings',
        () => api.updateVoiceSettings({ polish_enabled: true }),
        'voice.updateSettings',
        { polish_enabled: true },
      ],
      [
        'polishVoiceTranscript',
        () => api.polishVoiceTranscript({ request_id: 'req-1', text: '嗯你好' }),
        'voice.polish',
        { request_id: 'req-1', text: '嗯你好' },
      ],
      [
        'cancelVoicePolish',
        () => api.cancelVoicePolish('req-1'),
        'voice.cancelPolish',
        { request_id: 'req-1' },
      ],
    ]
    expect(cases).toHaveLength(78)
    for (const [label, invoke, route, body] of cases) {
      requests.length = 0
      await invoke()
      expect(requests, label).toHaveLength(1)
      expect(requests[0]?.method, label).toBe(route)
      expect(requests[0]?.body, label).toEqual(body)
      const headers = requests[0]?.init.headers as Record<string, string>
      expect(headers.authorization, label).toBe(`Bearer ${TOKEN}`)
      expect(headers['content-type'], label).toBe('application/json')
    }
    requests.length = 0
    await api.deleteProject('p1')
    expect(requests[0]).toMatchObject({ method: 'project.delete', body: { id: 'p1' } })
    requests.length = 0
    await api.markReportsRead('t1', 234)
    expect(requests[0]).toMatchObject({
      method: 'report.markRead',
      body: { taskId: 't1', readAt: 234 },
    })
    requests.length = 0
    const abort = new AbortController()
    await api.polishVoiceTranscript({ request_id: 'req-2', text: '嗯你好' }, abort.signal)
    expect(requests[0]?.init.signal).toBe(abort.signal)
    requests.length = 0
    await api.polishVoiceTranscript({ request_id: 'req-3', text: '嗯你好' })
    expect(requests[0]?.init.signal).toBeUndefined()
  })

  it('preserves delivery and interrupt results including pasted_before_blocker', async () => {
    const deliveryResults: MessageDeliveryResult[] = [
      { node_id: 'n1', name: 'A', delivery: 'delivered' },
      { node_id: 'n2', name: 'B', delivery: 'queued', reason: 'still_busy' },
      {
        node_id: 'n3',
        name: 'C',
        delivery: 'failed',
        reason: 'pasted_before_blocker',
      },
    ]
    const interruptResults: NodeInterruptResult[] = [
      { node_id: 'n1', name: 'A', interrupt: 'interrupted' },
    ]
    const { transport } = createHarness({
      responder: (method) => {
        if (method === 'message.send') return deliveryResults
        if (method === 'node.interrupt') return interruptResults
        return undefined
      },
    })
    await expect(transport.api.sendMessage({ task_id: 't1' })).resolves.toEqual(deliveryResults)
    await expect(transport.api.interruptNode('t1', 'n1')).resolves.toEqual(interruptResults)
    await expect(
      transport.api.sendModelCommand('t1', 'n1', 'provider/model')
    ).resolves.toBeUndefined()
    transport.dispose()
  })

  it('unwraps { ok, data } and converts kernel errors to redacted Errors', async () => {
    let mode: 'data' | 'void' | 'error' | 'status' = 'data'
    const { transport } = createHarness()
    const fetchFn = vi.fn(async () => {
      if (mode === 'data') return jsonResponse(200, { ok: true, data: { value: 42 } })
      if (mode === 'void') return jsonResponse(200, { ok: true })
      if (mode === 'error') return jsonResponse(400, { ok: false, error: `bad token ${TOKEN}` })
      return jsonResponse(500, { ok: false })
    }) as unknown as typeof fetch
    const t = createKernelTransport({
      url: BASE_URL,
      token: TOKEN,
      fetchFn,
      createWebSocket: (url) => new FakeWebSocket(url),
      autoConnect: false,
    })
    await expect(t.call('snapshot')).resolves.toEqual({ value: 42 })
    mode = 'void'
    await expect(t.call('project.rename', { id: 'p1', name: 'x' })).resolves.toBeUndefined()
    mode = 'error'
    await expect(t.call('snapshot')).rejects.toThrow('bad token [redacted]')
    mode = 'status'
    await expect(t.call('snapshot')).rejects.toThrow('Kernel error (500)')
    expect(redactKernelToken(`ws://x/ws?token=${TOKEN}&subscribe=a`, TOKEN)).toBe(
      'ws://x/ws?token=[redacted]&subscribe=a'
    )
    transport.dispose()
    t.dispose()
  })

  it('whitelists settings.update to 3 validated fields and fires uiSettings.update post-hook with full result', async () => {
    expect(
      pickRecoverySettings({
        auto_restore_on_startup: true,
        auto_continue_interrupted: 'yes' as unknown as boolean,
        auto_sleep_idle_minutes: -1,
        quit_behavior: 'ask',
      } as never)
    ).toEqual({ auto_restore_on_startup: true })
    expect(pickRecoverySettings({ auto_sleep_idle_minutes: 2.5 })).toEqual({
      auto_sleep_idle_minutes: 2.5,
    })
    expect(pickRecoverySettings({ auto_sleep_idle_minutes: Number.NaN })).toEqual({})

    const full = {
      onboarding_dismissed: true,
      star_card_state: 'done',
      desktop_notifications: false,
      dock_badge: true,
      notify_on_user_report: false,
      default_node_view: 'chat',
    }
    const hook = vi.fn()
    let fail = false
    const { transport } = createHarness({
      onUiSettingsChanged: hook,
      responder: () => {
        if (fail) throw new Error('unused')
        return full
      },
    })
    const result = await transport.api.updateUiSettings({ dock_badge: true })
    expect(result).toEqual(full)
    expect(hook).toHaveBeenCalledWith(full)
    const failing = createKernelTransport({
      url: BASE_URL,
      token: TOKEN,
      fetchFn: (async () =>
        jsonResponse(400, { ok: false, error: 'nope' })) as unknown as typeof fetch,
      createWebSocket: (url) => new FakeWebSocket(url),
      autoConnect: false,
      onUiSettingsChanged: hook,
    })
    fail = true
    await expect(failing.api.updateUiSettings({ dock_badge: false })).rejects.toThrow('nope')
    expect(hook).toHaveBeenCalledTimes(1)
    transport.dispose()
    failing.dispose()
  })
})

describe('kernel WebSocket client', () => {
  it('connects muted, dispatches events, buffers pre-listener events, and unsubscribes synchronously', () => {
    const { transport } = createHarness()
    const ws = FakeWebSocket.instances[0]
    expect(ws?.url).toBe(buildKernelWsUrl(BASE_URL, TOKEN, null))
    expect(ws?.url).toContain('subscribe=__none__')
    ws?.open()
    expect(JSON.parse(ws?.sent[0] ?? '{}')).toEqual({ type: 'subscribe_terminal', node_id: null })

    ws?.emit({ type: 'projects', projects: [] })
    const seen: string[] = []
    const unsub = transport.api.onEvent((event) => seen.push(event.type))
    expect(seen).toEqual(['projects'])
    ws?.emit('{not json')
    ws?.emit({ type: 'reports', task_id: 't1' })
    expect(seen).toEqual(['projects', 'reports'])
    expect(typeof unsub).toBe('function')
    unsub()
    unsub()
    ws?.emit({ type: 'reports', task_id: 't2' })
    expect(seen).toEqual(['projects', 'reports'])
    transport.dispose()
  })

  it('tracks active terminal synchronously, falls back to RPC for input when WS is not open, and routes >1MiB via HTTP', async () => {
    const { transport, requests } = createHarness()
    const ws = FakeWebSocket.instances[0]
    await transport.api.setActiveTerminal('n-1')
    expect(transport.getActiveTerminalId()).toBe('n-1')
    await transport.api.setActiveTerminal('n-1')
    ws?.open()
    expect(JSON.parse(ws?.sent[0] ?? '{}')).toEqual({ type: 'subscribe_terminal', node_id: 'n-1' })
    expect(ws?.sent).toHaveLength(1)

    await transport.api.terminalInput('n-1', 'ls\r')
    expect(JSON.parse(ws?.sent[1] ?? '{}')).toEqual({
      type: 'terminal_input',
      node_id: 'n-1',
      data: 'ls\r',
    })
    await transport.api.terminalInput('n-1', '')
    expect(ws?.sent).toHaveLength(2)
    await transport.api.terminalInput('n-1', 'x'.repeat(1024 * 1024 + 1))
    await transport.api.terminalComposing('n-1', true)
    expect(requests.map((r) => r.method)).toEqual(['terminal.input'])

    ws?.close()
    await transport.api.terminalInput('n-1', 'pwd\r')
    await transport.api.terminalComposing('n-1', false)
    expect(requests.slice(1).map((r) => [r.method, r.body])).toEqual([
      ['terminal.input', { node_id: 'n-1', data: 'pwd\r' }],
      ['terminal.composing', { node_id: 'n-1', composing: false }],
    ])
    transport.dispose()
  })

  it('routes escape-heavy input whose serialized WS frame exceeds 1 MiB over HTTP', async () => {
    const { transport, requests } = createHarness()
    const ws = FakeWebSocket.instances[0]
    ws?.open()
    // Raw length ~200 KiB (< 1 MiB), but each ESC expands to 6 chars in JSON (~1.2 MiB frame).
    const escapeHeavy = '\u001b'.repeat(200 * 1024)
    await transport.api.terminalInput('n-1', escapeHeavy)
    expect(ws?.sent.filter((frame) => frame.includes('terminal_input'))).toHaveLength(0)
    expect(requests.map((r) => r.method)).toEqual(['terminal.input'])
    expect(requests[0]?.body).toEqual({ node_id: 'n-1', data: escapeHeavy })
    transport.dispose()
  })

  it('clears a pending reconnect timer and closes the previous socket when connect() is called again', () => {
    const { transport, timers } = createHarness()
    const first = FakeWebSocket.instances[0]
    first?.open()
    first?.close()
    expect(timers.size).toBe(1)

    transport.connect()
    expect(timers.size).toBe(0)
    expect(FakeWebSocket.instances).toHaveLength(2)
    const second = FakeWebSocket.instances[1]
    second?.open()

    // Calling connect() while open closes the prior socket without scheduling a stray reconnect.
    transport.connect()
    expect(second?.closed).toBe(true)
    expect(timers.size).toBe(0)
    expect(FakeWebSocket.instances).toHaveLength(3)
    transport.dispose()
  })

  it('reconnects after a fixed 500ms, resends subscribe_terminal, then fires onReconnect once per reconnect', () => {
    const { transport, timers, runNextTimer } = createHarness()
    const onReconnect = vi.fn()
    transport.onReconnect(onReconnect)
    const first = FakeWebSocket.instances[0]
    first?.open()
    expect(onReconnect).not.toHaveBeenCalled()
    transport.api.setActiveTerminal('n-7')

    first?.close()
    expect(timers.size).toBe(1)
    expect(runNextTimer()).toBe(KERNEL_WS_RECONNECT_MS)
    const second = FakeWebSocket.instances[1]
    expect(second?.url).toContain('subscribe=n-7')
    second?.open()
    expect(JSON.parse(second?.sent[0] ?? '{}')).toEqual({
      type: 'subscribe_terminal',
      node_id: 'n-7',
    })
    expect(onReconnect).toHaveBeenCalledTimes(1)

    // Stale socket close after replacement must not schedule another reconnect.
    first?.onclose?.()
    expect(timers.size).toBe(0)
    transport.dispose()
    second?.close()
    expect(timers.size).toBe(0)
  })

  it('schedules reconnect when WebSocket construction throws synchronously', () => {
    let attempts = 0
    const { timers, runNextTimer, transport } = createHarness({
      createWebSocket: (url) => {
        attempts += 1
        if (attempts === 1) throw new Error('SecurityError')
        return new FakeWebSocket(url)
      },
    })
    expect(attempts).toBe(1)
    expect(timers.size).toBe(1)
    runNextTimer()
    expect(attempts).toBe(2)
    transport.dispose()
  })

  it('setEndpoint switches RPC + WS to the new url/token, closes the old socket, and re-subscribes on open', async () => {
    const { transport, requests, timers } = createHarness()
    const onReconnect = vi.fn()
    transport.onReconnect(onReconnect)
    await transport.api.setActiveTerminal('n-9')
    const first = FakeWebSocket.instances[0]
    first?.open()
    first?.close()
    expect(timers.size).toBe(1)

    transport.setEndpoint('http://127.0.0.1:49999/', 'c'.repeat(64))
    expect(timers.size).toBe(0)
    const second = FakeWebSocket.instances[1]
    expect(second?.url).toBe(`ws://127.0.0.1:49999/ws?token=${'c'.repeat(64)}&subscribe=n-9`)
    second?.open()
    expect(JSON.parse(second?.sent[0] ?? '{}')).toEqual({
      type: 'subscribe_terminal',
      node_id: 'n-9',
    })
    expect(onReconnect).toHaveBeenCalledTimes(1)

    await transport.call('snapshot')
    expect(requests.at(-1)?.url).toBe('http://127.0.0.1:49999/rpc/snapshot')
    expect((requests.at(-1)?.init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${'c'.repeat(64)}`
    )
    transport.dispose()
  })

  it('composes with the 18 host members into the exact 100-member AgentStudioBridge surface', () => {
    const { transport } = createHarness()
    const hostMembers: Pick<
      AgentStudioBridge,
      | 'platform'
      | 'getAppInfo'
      | 'pickDirectory'
      | 'openPath'
      | 'openExternal'
      | 'readClipboardImage'
      | 'readClipboardText'
      | 'previewClipboardImage'
      | 'releaseClipboardImage'
      | 'syncTheme'
      | 'reportWindowFocus'
      | 'onOpenSettings'
      | 'onNotificationNavigate'
      | 'voiceGetState'
      | 'voiceStart'
      | 'voiceStop'
      | 'voiceCancel'
      | 'onVoiceState'
    > = {
      platform: 'darwin',
      getAppInfo: vi.fn(),
      pickDirectory: vi.fn(),
      openPath: vi.fn(),
      openExternal: vi.fn(),
      readClipboardImage: vi.fn(),
      readClipboardText: vi.fn(),
      previewClipboardImage: vi.fn(),
      releaseClipboardImage: vi.fn(),
      syncTheme: vi.fn(),
      reportWindowFocus: vi.fn(),
      onOpenSettings: vi.fn(),
      onNotificationNavigate: vi.fn(),
      voiceGetState: vi.fn(),
      voiceStart: vi.fn(),
      voiceStop: vi.fn(),
      voiceCancel: vi.fn(),
      onVoiceState: vi.fn(),
    }
    const composed = { ...transport.api, ...hostMembers }
    expect(Object.keys(composed)).toHaveLength(100)
    transport.dispose()
  })
})
