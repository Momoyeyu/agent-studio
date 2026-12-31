import { readFileSync } from 'node:fs'
import { type ComponentType, createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildLlmSavePatch,
  buildLlmTestInput,
} from '../../src/renderer/src/components/settings/llm-section-utils.ts'
import {
  DEFAULT_LLM_CONFIG_VIEW,
  type LlmConfigPatch,
  type LlmConfigView,
  type LlmTestInput,
  type LlmTestResult,
  toLlmConfigView,
} from '../../src/shared/llm.ts'
import { deferred, hookHarness as harness, settle } from '../fixtures/settings-section-harness.ts'

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../fixtures/settings-section-harness.ts')).hookHarness.hooks,
}))

vi.mock('@/ui', async () => {
  const h = (await import('../fixtures/settings-section-harness.ts')).hookHarness
  const record = (props: Record<string, unknown>) => {
    const id = props['data-testid']
    if (typeof id === 'string') h.byTestId.set(id, props)
    return props
  }
  const wrap = (Comp: unknown) => (props: Record<string, unknown>) =>
    createElement(Comp as ComponentType<Record<string, unknown>>, record(props))
  const { Input } = await vi.importActual<{ Input: unknown }>('../../src/ui/Input.tsx')
  const { Button } = await vi.importActual<{ Button: unknown }>('../../src/ui/Button.tsx')
  const { Switch } = await vi.importActual<{ Switch: unknown }>('../../src/ui/Switch.tsx')
  const { Badge } = await vi.importActual<{ Badge: unknown }>('../../src/ui/Badge.tsx')
  const { IconButton } = await vi.importActual<{ IconButton: unknown }>(
    '../../src/ui/IconButton.tsx'
  )
  const { cn } = await import('../../src/ui/cn.ts')
  const { formatErrorMessage } = await import('../../src/ui/format-error.ts')
  const { createImeCompositionTracker } = await import('../../src/ui/ime-guard.ts')
  const register = (id: string, props: Record<string, unknown>) => {
    h.byTestId.set(id, props)
  }
  const ConfirmDialog = (props: Record<string, unknown>) => {
    const prefix = typeof props['data-testid'] === 'string' ? props['data-testid'] : 'dialog'
    register(prefix, props)
    const confirm = () => {
      void (async () => {
        await (props.onConfirm as (() => Promise<void> | void) | undefined)?.()
        ;(props.onClose as (() => void) | undefined)?.()
      })().catch(() => undefined)
    }
    const cancelProps = record({
      'data-testid': `${prefix}-cancel`,
      onClick: () => (props.onClose as (() => void) | undefined)?.(),
    })
    const confirmProps = record({ 'data-testid': `${prefix}-confirm`, onClick: confirm })
    return createElement(
      'div',
      { role: 'dialog', 'data-testid': prefix },
      createElement('h2', null, props.title as never),
      createElement('p', null, props.description as never),
      createElement('button', { type: 'button', ...cancelProps }, props.cancelLabel as never),
      createElement('button', { type: 'button', ...confirmProps }, props.confirmLabel as never)
    )
  }
  return {
    Input: wrap(Input),
    Button: wrap(Button),
    Switch: wrap(Switch),
    Badge: wrap(Badge),
    IconButton: wrap(IconButton),
    ConfirmDialog,
    cn,
    formatErrorMessage,
    useImeCompositionGuard: () => {
      const ref = h.hooks.useRef<ReturnType<typeof createImeCompositionTracker> | null>(null)
      ref.current ??= createImeCompositionTracker()
      return ref.current
    },
  }
})

interface LlmProps {
  config: LlmConfigView
  loaded: boolean
  onSave: (patch: LlmConfigPatch) => Promise<void>
  onTest: (draft: LlmTestInput) => Promise<LlmTestResult>
}

const { LlmSection } = await vi.importActual<{ LlmSection: ComponentType<LlmProps> }>(
  '../../src/renderer/src/components/settings/LlmSection.tsx'
)
const { TooltipProvider } = await vi.importActual<{
  TooltipProvider: ComponentType<{ children?: ReactNode }>
}>('../../src/ui/Tooltip.tsx')

const cfg = (base_url: string, model: string, api_key = '') =>
  toLlmConfigView({ base_url, model, api_key })
const saveMock = () =>
  vi.fn<(patch: LlmConfigPatch) => Promise<void>>().mockResolvedValue(undefined)
const makeProps = (overrides: Partial<LlmProps> = {}): LlmProps => ({
  config: DEFAULT_LLM_CONFIG_VIEW,
  loaded: true,
  onSave: saveMock(),
  onTest: vi
    .fn<(draft: LlmTestInput) => Promise<LlmTestResult>>()
    .mockResolvedValue({ ok: true, latency_ms: 320 }),
  ...overrides,
})
const renderLlm = (props: LlmProps): string => {
  let html = ''
  for (let pass = 0; pass < 10; pass += 1) {
    const before = harness.version()
    harness.begin()
    html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(LlmSection, props))
    )
    harness.flush()
    if (harness.version() === before) break
  }
  return html
}
const propsOf = harness.propsOf
const change = (testId: string, value: string) => {
  const handler = propsOf(testId).onChange as (e: { target: { value: string } }) => void
  handler({ target: { value } })
}
const blur = (testId: string) => {
  const handler = propsOf(testId).onBlur as () => void
  handler()
}
const click = (testId: string) => {
  const handler = propsOf(testId).onClick as () => void
  handler()
}
const enter = (testId: string, nativeEvent: Record<string, unknown> = { key: 'Enter' }) => {
  let prevented = false
  const preventDefault = () => {
    prevented = true
  }
  const handler = propsOf(testId).onKeyDown as (e: Record<string, unknown>) => void
  handler({ key: 'Enter', nativeEvent, preventDefault })
  return prevented
}

afterEach(() => harness.reset())

describe('LlmSection endpoint classification and gating', () => {
  it('shows loopback badge updating live and cloud badge for https remote URLs', () => {
    const props = makeProps({ config: cfg('http://127.0.0.1:11434/v1', 'local-m') })
    let html = renderLlm(props)
    expect(html).toContain('本机 · 数据不出本机')
    expect(html).toContain('lucide-laptop')
    expect(html).not.toContain('role="alert"')
    change('setting-llm-base-url', 'http://localhost:8080/v1')
    html = renderLlm(props)
    expect(html).toContain('本机 · 数据不出本机')
    expect(propsOf('setting-llm-endpoint-badge')['data-kind']).toBe('loopback')

    const cloudCfg = cfg('https://api.openai.com/v1', 'gpt-4o-mini', 'sk-test-12345678')
    html = renderLlm(makeProps({ config: cloudCfg }))
    expect(html).toContain('云端 · 请求将发送到该服务')
    expect(html).toContain('lucide-cloud')
    expect(html).not.toContain('本机 · 数据不出本机')
    expect(propsOf('setting-llm-endpoint-badge')['data-kind']).toBe('cloud')
  })

  it('renders neutral unset state for empty or whitespace-only draft with enabled save', () => {
    const props = makeProps()
    expect(renderLlm(props)).not.toContain('role="alert"')
    expect(harness.byTestId.has('setting-llm-endpoint-badge')).toBe(false)
    expect(propsOf('setting-llm-save').disabled).toBe(false)
    change('setting-llm-base-url', '   ')
    expect(renderLlm(props)).not.toContain('role="alert"')
    expect(harness.byTestId.has('setting-llm-endpoint-badge')).toBe(false)
    expect(propsOf('setting-llm-save').disabled).toBe(false)
  })

  it('blocks save and shows https/credentials validation for invalid URLs on blur, Enter and 保存', async () => {
    const onSave = saveMock()
    const props = makeProps({ onSave })
    renderLlm(props)
    for (const bad of ['http://api.openai.com/v1', 'https://user:pw@example.com/v1', 'not a url']) {
      change('setting-llm-base-url', bad)
      const html = renderLlm(props)
      expect(html).toContain('data-testid="setting-llm-endpoint-error"')
      expect(html).toContain('https://')
      expect(html).toContain('账号密码')
      expect(propsOf('setting-llm-base-url').invalid).toBe(true)
      expect(propsOf('setting-llm-save').disabled).toBe(true)
      blur('setting-llm-base-url')
      enter('setting-llm-base-url')
      click('setting-llm-save')
      await settle()
      expect(onSave).not.toHaveBeenCalled()
    }
  })

  it('clears endpoint with empty base_url patch and disables all inputs while not loaded', async () => {
    const onSave = saveMock()
    const props = makeProps({ config: cfg('https://api.openai.com/v1', ''), onSave })
    renderLlm(props)
    change('setting-llm-base-url', '')
    renderLlm(props)
    blur('setting-llm-base-url')
    await settle()
    expect(onSave).toHaveBeenCalledWith({ base_url: '' })

    renderLlm(makeProps({ loaded: false, onSave }))
    const ids = ['base-url', 'model', 'api-key', 'test', 'save', 'toggle-key']
    for (const id of ids) expect(propsOf(`setting-llm-${id}`).disabled).toBe(true)
  })
})

describe('LlmSection drafts, API key and save semantics', () => {
  it('commits base URL and model on blur and non-IME Enter once, never firing onTest implicitly', async () => {
    const onSave = saveMock()
    const onTest = vi.fn<(draft: LlmTestInput) => Promise<LlmTestResult>>()
    const props = makeProps({ config: cfg('http://127.0.0.1:11434/v1', 'old-m'), onSave, onTest })
    renderLlm(props)
    await settle()
    expect(onTest).not.toHaveBeenCalled()

    change('setting-llm-base-url', 'http://127.0.0.1:8080/v1')
    renderLlm(props)
    blur('setting-llm-base-url')
    blur('setting-llm-base-url')
    await settle()
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenLastCalledWith({ base_url: 'http://127.0.0.1:8080/v1' })

    change('setting-llm-model', 'new-m')
    renderLlm(props)
    expect(enter('setting-llm-model')).toBe(true)
    blur('setting-llm-model')
    await settle()
    expect(onSave).toHaveBeenCalledTimes(2)
    expect(onSave).toHaveBeenLastCalledWith({ model: 'new-m' })

    change('setting-llm-model', '候选词')
    renderLlm(props)
    expect(enter('setting-llm-model', { isComposing: true, keyCode: 229 })).toBe(false)
    expect(enter('setting-llm-model', { isComposing: false, keyCode: 229 })).toBe(false)
    const startComposition = propsOf('setting-llm-model').onCompositionStart as () => void
    startComposition()
    renderLlm(props)
    expect(enter('setting-llm-model')).toBe(false)
    expect(onSave).toHaveBeenCalledTimes(2)
    expect(onTest).not.toHaveBeenCalled()
  })

  it('keeps a different provider as a draft until an explicit key decision', async () => {
    const onSave = saveMock()
    const props = makeProps({
      config: cfg('https://one.example/v1', 'old', 'test-old-value'),
      onSave,
    })
    renderLlm(props)
    change('setting-llm-base-url', 'https://two.example/v1')
    renderLlm(props)
    blur('setting-llm-base-url')
    change('setting-llm-model', 'new')
    renderLlm(props)
    blur('setting-llm-model')
    await settle()
    expect(onSave).not.toHaveBeenCalled()
    expect(propsOf('setting-llm-save').disabled).toBe(true)
    expect(propsOf('setting-llm-api-key').placeholder).not.toContain('alue')
    change('setting-llm-api-key', 'replacement')
    renderLlm(props)
    blur('setting-llm-api-key')
    expect(onSave).not.toHaveBeenCalled()
    click('setting-llm-save')
    await settle()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      base_url: 'https://two.example/v1',
      model: 'new',
      api_key: 'replacement',
    })
  })

  it('discards stale test feedback after the draft changes', async () => {
    const pending = deferred<LlmTestResult>()
    const props = makeProps({
      config: cfg('http://localhost:8123/v1', 'old'),
      onTest: () => pending.promise,
    })
    renderLlm(props)
    click('setting-llm-test')
    change('setting-llm-model', 'new')
    renderLlm(props)
    pending.resolve({ ok: true, latency_ms: 2 })
    await settle()
    expect(renderLlm(props)).not.toContain('连接成功')
  })

  it('keeps blank key box unchanged (api_key omitted, never empty string) and shows hint placeholder', async () => {
    const onSave = saveMock()
    const props = makeProps({
      config: cfg('https://api.openai.com/v1', 'gpt-4o-mini', 'sk-test-abcd1234'),
      onSave,
    })
    renderLlm(props)
    expect(propsOf('setting-llm-api-key').placeholder).toBe('••••1234')
    expect(propsOf('setting-llm-api-key').type).toBe('password')
    expect(propsOf('setting-llm-api-key').value).toBe('')

    blur('setting-llm-api-key')
    change('setting-llm-api-key', '   ')
    blur('setting-llm-api-key')
    await settle()
    expect(onSave).not.toHaveBeenCalled()

    change('setting-llm-model', 'gpt-4o-mini-2024-07-18')
    renderLlm(props)
    click('setting-llm-save')
    await settle()
    expect(onSave).toHaveBeenCalledTimes(1)
    const patch = onSave.mock.calls[0]?.[0]
    expect(patch?.api_key).toBeUndefined()
    expect(patch && 'api_key' in patch).toBe(false)
    expect(patch).toEqual({
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini-2024-07-18',
    })
  })

  it('sends typed api_key on blur, toggles visibility, and 清除 sends null only on explicit click', async () => {
    const onSave = saveMock()
    const props = makeProps({
      config: cfg('https://api.openai.com/v1', 'gpt-4o-mini', 'sk-test-abcd1234'),
      onSave,
    })
    const html = renderLlm(props)
    expect(html).not.toContain('sk-test-abcd1234')
    expect(harness.byTestId.has('setting-llm-clear-key')).toBe(true)
    expect(onSave).not.toHaveBeenCalled()

    click('setting-llm-toggle-key')
    expect(renderLlm(props)).toContain('type="text"')
    expect(propsOf('setting-llm-api-key').type).toBe('text')
    click('setting-llm-toggle-key')
    renderLlm(props)
    expect(propsOf('setting-llm-api-key').type).toBe('password')
    expect(onSave).not.toHaveBeenCalled()

    change('setting-llm-api-key', 'sk-new-key-9999')
    renderLlm(props)
    blur('setting-llm-api-key')
    await settle()
    expect(onSave).toHaveBeenNthCalledWith(1, { api_key: 'sk-new-key-9999' })

    click('setting-llm-clear-key')
    renderLlm(props)
    expect(onSave).toHaveBeenCalledTimes(1)
    click('setting-llm-clear-key-confirm-confirm')
    await settle()
    expect(onSave).toHaveBeenNthCalledWith(2, { api_key: null })
    expect(onSave.mock.calls[1]?.[0]).toEqual({ api_key: null })

    renderLlm(makeProps())
    expect(harness.byTestId.has('setting-llm-clear-key')).toBe(false)
  })

  it('shows inline error from rejected onSave and rejected 清除 without crashing', async () => {
    const onSave = vi
      .fn<(patch: LlmConfigPatch) => Promise<void>>()
      .mockRejectedValueOnce(
        new Error("Error invoking remote method 'llm:set': Error: 非本机地址需使用 https://")
      )
      .mockRejectedValueOnce(new Error('清除失败：服务拒绝'))
    const props = makeProps({
      config: cfg('https://api.openai.com/v1', 'gpt-4o-mini', 'sk-test-abcd1234'),
      onSave,
    })
    renderLlm(props)
    change('setting-llm-model', 'bad-model')
    renderLlm(props)
    click('setting-llm-save')
    await settle()
    let html = renderLlm(props)
    expect(html).toContain('role="alert"')
    expect(html).toContain('非本机地址需使用 https://')
    expect(html).not.toContain('Error invoking remote method')

    click('setting-llm-clear-key')
    renderLlm(props)
    click('setting-llm-clear-key-confirm-confirm')
    await settle()
    html = renderLlm(props)
    expect(html).toContain('清除失败：服务拒绝')
    expect(propsOf('setting-llm-save').disabled).toBe(false)
  })
})

describe('LlmSection 测试连接 and pure patch helpers', () => {
  it('fires onTest only on explicit click with unsaved draft and renders pending/ok/fail states', async () => {
    const pendingResult = deferred<LlmTestResult>()
    const onTest = vi
      .fn<(draft: LlmTestInput) => Promise<LlmTestResult>>()
      .mockImplementationOnce(() => pendingResult.promise)
      .mockResolvedValueOnce({ ok: false, latency_ms: 90, message: '认证失败（401）' })
    const props = makeProps({ onTest })
    renderLlm(props)
    await settle()
    expect(onTest).not.toHaveBeenCalled()

    change('setting-llm-base-url', 'https://api.openai.com/v1')
    change('setting-llm-model', 'gpt-4o-mini')
    renderLlm(props)
    blur('setting-llm-base-url')
    enter('setting-llm-model')
    blur('setting-llm-model')
    await settle()
    expect(onTest).not.toHaveBeenCalled()

    click('setting-llm-test')
    await settle()
    expect(onTest).toHaveBeenCalledTimes(1)
    expect(onTest).toHaveBeenLastCalledWith({
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    })
    expect(renderLlm(props)).toContain('aria-busy="true"')
    expect(propsOf('setting-llm-test').loading).toBe(true)

    click('setting-llm-test')
    expect(onTest).toHaveBeenCalledTimes(1)

    pendingResult.resolve({ ok: true, latency_ms: 320 })
    await settle()
    let html = renderLlm(props)
    expect(html).toContain('连接成功 · 320 ms')
    expect(propsOf('setting-llm-test').loading).toBe(false)

    change('setting-llm-api-key', 'sk-draft-77889900')
    renderLlm(props)
    click('setting-llm-test')
    await settle()
    html = renderLlm(props)
    expect(onTest).toHaveBeenCalledTimes(2)
    expect(onTest).toHaveBeenLastCalledWith({
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      api_key: 'sk-draft-77889900',
    })
    expect(html).toContain('认证失败（401）')
  })

  it('builds patches and test input omitting blank api_key', () => {
    const blankSave = buildLlmSavePatch({
      baseUrl: ' https://api.openai.com/v1 ',
      model: ' m ',
      apiKey: '  ',
    })
    expect('api_key' in blankSave).toBe(false)
    expect(blankSave).toEqual({ base_url: 'https://api.openai.com/v1', model: 'm' })
    expect('api_key' in buildLlmTestInput({ baseUrl: '', model: '', apiKey: '' })).toBe(false)
    expect(buildLlmSavePatch({ baseUrl: '', model: 'm', apiKey: 'sk-1' })).toEqual({
      base_url: '',
      model: 'm',
      api_key: 'sk-1',
    })
  })

  it('uses neutral public placeholders and keeps source pure, toast-free and without speech wording', () => {
    const html = renderLlm(makeProps())
    expect(html).toContain('placeholder="https://api.openai.com/v1"')
    expect(html).toContain('placeholder="gpt-4o-mini"')
    const url = '../../src/renderer/src/components/settings/LlmSection.tsx'
    const src = readFileSync(new URL(url, import.meta.url), 'utf8')
    expect(src).not.toMatch(/useToast|toast\.|window\.|bridge\/|\bapi\./)
    expect(src).not.toMatch(/语音|音频|听写|润色|识别|\bvoice\b|\basr\b|\bpolish\b|\bspeech\b/i)
    expect(src).not.toMatch(/\/Users\//)
    expect(src).toContain('export const LlmSection: (props: LlmSectionProps) => JSX.Element')
  })
})

describe('LlmSection API-key draft across Base URL edits (#26.1)', () => {
  const NOTICE = 'data-testid="setting-llm-key-draft-notice"'

  it('keeps the typed key draft and warns explicitly when switching away from its endpoint', async () => {
    const onSave = saveMock()
    const props = makeProps({
      config: cfg('https://one.example/v1', 'old-m', 'test-old-value'),
      onSave,
    })
    renderLlm(props)
    change('setting-llm-api-key', 'sk-typed-draft')
    expect(renderLlm(props)).not.toContain(NOTICE)

    change('setting-llm-base-url', 'https://two.example/v1')
    const html = renderLlm(props)
    expect(propsOf('setting-llm-api-key').value).toBe('sk-typed-draft')
    expect(html).toContain(NOTICE)
    expect(html).toContain('role="alert"')

    blur('setting-llm-base-url')
    blur('setting-llm-api-key')
    await settle()
    expect(onSave).not.toHaveBeenCalled()
    expect(propsOf('setting-llm-save').disabled).toBe(false)

    click('setting-llm-save')
    await settle()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      base_url: 'https://two.example/v1',
      model: 'old-m',
      api_key: 'sk-typed-draft',
    })
  })

  it('clears the warning when the draft is emptied or the URL returns to its origin endpoint', () => {
    const props = makeProps({
      config: cfg('https://one.example/v1', 'old-m', 'test-old-value'),
    })
    renderLlm(props)
    change('setting-llm-api-key', 'sk-typed-draft')
    renderLlm(props)
    change('setting-llm-base-url', 'https://one.example/v1/')
    expect(renderLlm(props)).not.toContain(NOTICE)

    change('setting-llm-base-url', 'https://two.example/v1')
    expect(renderLlm(props)).toContain(NOTICE)

    change('setting-llm-base-url', 'https://one.example/v1')
    expect(renderLlm(props)).not.toContain(NOTICE)

    change('setting-llm-base-url', 'https://two.example/v1')
    expect(renderLlm(props)).toContain(NOTICE)
    click('setting-llm-discard-key-draft')
    expect(renderLlm(props)).not.toContain(NOTICE)
    expect(propsOf('setting-llm-api-key').value).toBe('')
  })

  it('does not warn during first-time setup when typing a key before a URL from an empty endpoint', () => {
    const props = makeProps()
    renderLlm(props)
    change('setting-llm-api-key', 'sk-first-time')
    renderLlm(props)
    change('setting-llm-base-url', 'https://one.example/v1')
    expect(renderLlm(props)).not.toContain(NOTICE)
    expect(propsOf('setting-llm-api-key').value).toBe('sk-first-time')
  })
})

describe('LlmSection clear-key confirmation (#26.2)', () => {
  it('opens a danger confirm dialog and does not clear on click or cancel', async () => {
    const onSave = saveMock()
    const props = makeProps({
      config: cfg('https://api.openai.com/v1', 'gpt-4o-mini', 'sk-test-abcd1234'),
      onSave,
    })
    expect(renderLlm(props)).not.toContain('setting-llm-clear-key-confirm')

    click('setting-llm-clear-key')
    const html = renderLlm(props)
    expect(html).toContain('role="dialog"')
    expect(propsOf('setting-llm-clear-key-confirm').danger).toBe(true)
    expect(onSave).not.toHaveBeenCalled()

    click('setting-llm-clear-key-confirm-cancel')
    await settle()
    expect(renderLlm(props)).not.toContain('setting-llm-clear-key-confirm-confirm')
    expect(onSave).not.toHaveBeenCalled()
  })
})

describe('LlmSection auto-save feedback cue (#26.3)', () => {
  const CUE = 'data-testid="setting-llm-autosaved"'

  it('shows a transient icon-led saved cue after blur/Enter auto-saves only, and clears on edit/expiry', async () => {
    vi.useFakeTimers()
    try {
      const onSave = saveMock()
      const props = makeProps({
        config: cfg('http://127.0.0.1:11434/v1', 'old-m'),
        onSave,
      })
      expect(renderLlm(props)).not.toContain(CUE)

      change('setting-llm-model', 'new-m')
      renderLlm(props)
      blur('setting-llm-model')
      await settle()
      expect(onSave).toHaveBeenCalledWith({ model: 'new-m' })
      const html = renderLlm(props)
      expect(html).toContain(CUE)
      expect(html).toContain('role="status"')
      expect(html).toContain('lucide-check')

      vi.advanceTimersByTime(1999)
      expect(renderLlm(props)).toContain(CUE)
      vi.advanceTimersByTime(1)
      expect(renderLlm(props)).not.toContain(CUE)

      change('setting-llm-model', 'next-m')
      renderLlm(props)
      enter('setting-llm-model')
      await settle()
      expect(renderLlm(props)).toContain(CUE)
      change('setting-llm-model', 'edited-m')
      expect(renderLlm(props)).not.toContain(CUE)

      renderLlm(props)
      click('setting-llm-save')
      await settle()
      expect(renderLlm(props)).not.toContain(CUE)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not show a saved cue when an auto-save fails', async () => {
    const onSave = vi
      .fn<(patch: LlmConfigPatch) => Promise<void>>()
      .mockRejectedValueOnce(new Error('保存失败：测试'))
    const props = makeProps({ config: cfg('http://127.0.0.1:11434/v1', 'old-m'), onSave })
    renderLlm(props)
    change('setting-llm-model', 'bad-m')
    renderLlm(props)
    blur('setting-llm-model')
    await settle()
    const html = renderLlm(props)
    expect(html).not.toContain('data-testid="setting-llm-autosaved"')
    expect(html).toContain('保存失败：测试')
  })
})

describe('LlmSection clearing Base URL with a saved key (#26.4)', () => {
  const CLEAR_BOTH = 'setting-llm-clear-endpoint'

  it('guides explicitly with a confirmed one-step clear-endpoint-and-key action while keeping binding safety', async () => {
    const onSave = saveMock()
    const props = makeProps({
      config: cfg('https://one.example/v1', 'old-m', 'test-old-value'),
      onSave,
    })
    renderLlm(props)
    change('setting-llm-base-url', '')
    let html = renderLlm(props)
    blur('setting-llm-base-url')
    await settle()
    expect(onSave).not.toHaveBeenCalled()
    expect(propsOf('setting-llm-save').disabled).toBe(true)
    expect(html).toContain('data-testid="setting-llm-clear-endpoint-hint"')
    expect(html).toContain(`data-testid="${CLEAR_BOTH}"`)

    click(CLEAR_BOTH)
    renderLlm(props)
    expect(onSave).not.toHaveBeenCalled()
    expect(propsOf(`${CLEAR_BOTH}-confirm`).danger).toBe(true)
    click(`${CLEAR_BOTH}-confirm-cancel`)
    await settle()
    expect(onSave).not.toHaveBeenCalled()

    click(CLEAR_BOTH)
    renderLlm(props)
    click(`${CLEAR_BOTH}-confirm-confirm`)
    await settle()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ base_url: '', api_key: null })

    const cleared = { ...props, config: cfg('', '') }
    html = renderLlm(cleared)
    expect(html).not.toContain('data-testid="setting-llm-clear-endpoint-hint"')
    expect(propsOf('setting-llm-save').disabled).toBe(false)
  })

  it('does not show the clear-both affordance when no key is saved', () => {
    const props = makeProps({ config: cfg('https://one.example/v1', 'old-m') })
    renderLlm(props)
    change('setting-llm-base-url', '')
    const html = renderLlm(props)
    expect(html).not.toContain('data-testid="setting-llm-clear-endpoint-hint"')
    expect(harness.byTestId.has(CLEAR_BOTH)).toBe(false)
  })
})

describe('LlmSection model input reasoning-model hint (#26.5)', () => {
  it('renders an icon-led tooltip hint next to the model field without inline clutter', () => {
    const html = renderLlm(makeProps())
    const hint = propsOf('setting-llm-model-hint')
    const tip = String(hint.tooltip ?? '')
    expect(tip).toContain('推理模型')
    expect(tip).toMatch(/截断|超时/)
    expect(tip).not.toMatch(/语音|音频|听写|润色|识别|\bvoice\b|\basr\b|\bpolish\b/i)
    expect(html).toContain('lucide-info')
    expect(hint['aria-label']).toBe('模型选择说明')
    expect(html).not.toContain(`>${tip}<`)
  })
})
