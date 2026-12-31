import { readFileSync } from 'node:fs'
import { type ComponentType, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { toVoiceSettingsView, type VoiceSettingsView } from '../../src/shared/voice-polish.ts'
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
  const { Button } = await vi.importActual<{ Button: unknown }>('../../src/ui/Button.tsx')
  const { Switch } = await vi.importActual<{ Switch: unknown }>('../../src/ui/Switch.tsx')
  const { Badge } = await vi.importActual<{ Badge: unknown }>('../../src/ui/Badge.tsx')
  const { cn } = await import('../../src/ui/cn.ts')
  const { formatErrorMessage } = await import('../../src/ui/format-error.ts')
  return { Button: wrap(Button), Switch: wrap(Switch), Badge: wrap(Badge), cn, formatErrorMessage }
})

interface VoiceProps {
  settings: VoiceSettingsView
  loaded: boolean
  onPolishEnabledChange: (enabled: boolean) => Promise<void>
  onOpenLlmSettings: () => void
}

const { VoiceSection } = await vi.importActual<{ VoiceSection: ComponentType<VoiceProps> }>(
  '../../src/renderer/src/components/settings/VoiceSection.tsx'
)

const polishMock = () => vi.fn<(enabled: boolean) => Promise<void>>().mockResolvedValue(undefined)
const makeProps = (
  settings: VoiceSettingsView,
  overrides: Partial<VoiceProps> = {}
): VoiceProps => ({
  settings,
  loaded: true,
  onPolishEnabledChange: polishMock(),
  onOpenLlmSettings: vi.fn<() => void>(),
  ...overrides,
})
const renderVoice = (props: VoiceProps): string => {
  let html = ''
  for (let pass = 0; pass < 10; pass += 1) {
    const before = harness.version()
    harness.begin()
    html = renderToStaticMarkup(createElement(VoiceSection, props))
    harness.flush()
    if (harness.version() === before) break
  }
  return html
}
const switchProps = () => harness.propsOf('setting-voice-polish')
const toggleSwitch = (next: boolean) => {
  const handler = switchProps().onCheckedChange as (checked: boolean) => void
  handler(next)
}
const clickJumpLink = () => {
  const handler = harness.propsOf('setting-voice-open-llm').onClick as () => void
  handler()
}

afterEach(() => harness.reset())

describe('VoiceSection static local status and BYOK gating', () => {
  it('renders read-only local offline ASR status row with icon, label and device-only note', () => {
    const onPolish = polishMock()
    const settings = toVoiceSettingsView({ polish_enabled: false }, false)
    const html = renderVoice(makeProps(settings, { onPolishEnabledChange: onPolish }))
    expect(html).toContain('本地识别')
    expect(html).toContain('本地离线语音识别')
    expect(html).toContain('使用本机离线模型识别语音，音频始终留在本机。')
    expect(html).not.toMatch(/SenseVoice|X-ASR|ITN|数字格式/i)
    expect(html).toContain('音频始终留在本机')
    expect(html).toContain('lucide-audio-lines')
    expect(html).toContain('data-testid="setting-voice-local-asr"')
    expect(onPolish).not.toHaveBeenCalled()
  })

  it('disables Switch off with inline jump link when !llm_configured and navigates on click', () => {
    const onPolish = polishMock()
    const onOpenLlm = vi.fn<() => void>()
    const settings = toVoiceSettingsView({ polish_enabled: true }, false)
    expect(settings.polish_enabled).toBe(true)
    expect(settings.polish_active).toBe(false)

    const html = renderVoice(
      makeProps(settings, {
        onPolishEnabledChange: onPolish,
        onOpenLlmSettings: onOpenLlm,
      })
    )
    expect(switchProps().disabled).toBe(true)
    expect(switchProps().checked).toBe(false)
    expect(html).toContain('aria-checked="false"')
    expect(html).toContain('需要先在「模型服务」中配置 API →')
    expect(harness.byTestId.has('setting-voice-open-llm')).toBe(true)
    expect(html).toContain('润色识别结果')
    expect(html).toContain('文本润色')

    toggleSwitch(true)
    expect(onPolish).not.toHaveBeenCalled()

    clickJumpLink()
    expect(onOpenLlm).toHaveBeenCalledTimes(1)
    expect(onPolish).not.toHaveBeenCalled()
  })

  it('forces Switch off and disabled even if polish_active were inconsistent while unconfigured', () => {
    const settings: VoiceSettingsView = {
      polish_enabled: true,
      polish_active: true,
      llm_configured: false,
    }
    renderVoice(makeProps(settings))
    expect(switchProps().checked).toBe(false)
    expect(switchProps().disabled).toBe(true)
  })

  it('enables Switch off when llm_configured && !polish_enabled with no jump link', () => {
    const onPolish = polishMock()
    const settings = toVoiceSettingsView({ polish_enabled: false }, true)
    const html = renderVoice(makeProps(settings, { onPolishEnabledChange: onPolish }))
    expect(switchProps().disabled).toBe(false)
    expect(switchProps().checked).toBe(false)
    expect(harness.byTestId.has('setting-voice-open-llm')).toBe(false)
    expect(html).not.toContain('需要先在「模型服务」中配置 API →')
    expect(html).toContain('data-testid="setting-voice-privacy"')
    expect(html).toContain('不会发送到模型服务')
  })

  it('binds Switch checked to polish_active rather than polish_enabled and disables while !loaded', () => {
    const stored = toVoiceSettingsView({ polish_enabled: true }, false)
    renderVoice(makeProps({ ...stored, polish_active: false, llm_configured: true }))
    expect(switchProps().checked).toBe(false)

    const active = toVoiceSettingsView({ polish_enabled: true }, true)
    const html = renderVoice(makeProps(active))
    expect(switchProps().checked).toBe(true)
    expect(html).toContain('aria-checked="true"')

    const onPolish = polishMock()
    renderVoice(makeProps(active, { loaded: false, onPolishEnabledChange: onPolish }))
    expect(switchProps().disabled).toBe(true)
    toggleSwitch(false)
    expect(onPolish).not.toHaveBeenCalled()
  })
})

describe('VoiceSection toggle, revert and adaptive privacy line', () => {
  it('switches privacy copy between active text-only cleanup and device-only local state', () => {
    const activeHtml = renderVoice(makeProps(toVoiceSettingsView({ polish_enabled: true }, true)))
    expect(activeHtml).toContain('data-testid="setting-voice-privacy"')
    expect(activeHtml).toContain('不含音频')
    expect(activeHtml).toContain('识别出的文字')
    expect(activeHtml).toContain('音频始终留在本机')
    expect(activeHtml).toContain('发送到你配置的模型服务')

    const offHtml = renderVoice(makeProps(toVoiceSettingsView({ polish_enabled: false }, true)))
    expect(offHtml).not.toContain('发送到你配置的模型服务')
    expect(offHtml).toContain('所有识别和文本都留在本机')
    expect(offHtml).toContain('不会发送到模型服务')
  })

  it('shows optimistic state while pending then reflects resolved settings after resolve', async () => {
    const d = deferred<void>()
    const onPolish = polishMock().mockImplementationOnce(() => d.promise)
    const off = toVoiceSettingsView({ polish_enabled: false }, true)
    const props = makeProps(off, { onPolishEnabledChange: onPolish })
    renderVoice(props)
    expect(switchProps().checked).toBe(false)

    toggleSwitch(true)
    const html = renderVoice(props)
    expect(onPolish).toHaveBeenCalledTimes(1)
    expect(onPolish).toHaveBeenLastCalledWith(true)
    expect(switchProps().checked).toBe(true)
    expect(switchProps().disabled).toBe(true)
    expect(html).toContain('aria-checked="true"')

    d.resolve(undefined)
    await settle()
    const enabled = toVoiceSettingsView({ polish_enabled: true }, true)
    const resolvedHtml = renderVoice(makeProps(enabled, { onPolishEnabledChange: onPolish }))
    expect(switchProps().checked).toBe(true)
    expect(switchProps().disabled).toBe(false)
    expect(resolvedHtml).toContain('发送到你配置的模型服务')
  })

  it('reverts optimistic toggle and shows inline error when onPolishEnabledChange rejects', async () => {
    const d = deferred<void>()
    const onPolish = polishMock()
      .mockImplementationOnce(() => d.promise)
      .mockResolvedValueOnce(undefined)
    const off = toVoiceSettingsView({ polish_enabled: false }, true)
    const props = makeProps(off, { onPolishEnabledChange: onPolish })
    renderVoice(props)

    toggleSwitch(true)
    renderVoice(props)
    expect(switchProps().checked).toBe(true)

    d.reject(new Error('BYOK 模型服务暂不可用'))
    await settle()
    const html = renderVoice(props)
    expect(switchProps().checked).toBe(false)
    expect(switchProps().disabled).toBe(false)
    expect(html).toContain('role="alert"')
    expect(html).toContain('BYOK 模型服务暂不可用')
    expect(html).toContain('所有识别和文本都留在本机')
    expect(harness.byTestId.has('setting-voice-open-llm')).toBe(false)

    toggleSwitch(true)
    await settle()
    const afterRetry = renderVoice(props)
    expect(onPolish).toHaveBeenCalledTimes(2)
    expect(onPolish).toHaveBeenLastCalledWith(true)
    expect(afterRetry).not.toContain('role="alert"')
  })

  it('reverts to on when toggle(false) rejects', async () => {
    const onPolish = polishMock().mockRejectedValueOnce(new Error('关闭被拒绝'))
    const active = toVoiceSettingsView({ polish_enabled: true }, true)
    const props = makeProps(active, { onPolishEnabledChange: onPolish })
    renderVoice(props)
    toggleSwitch(false)
    await settle()
    const html = renderVoice(props)
    expect(onPolish).toHaveBeenCalledWith(false)
    expect(switchProps().checked).toBe(true)
    expect(html).toContain('关闭被拒绝')
  })

  it('keeps VoiceSection source pure and free of direct api, bridge or toast usage', () => {
    const url = '../../src/renderer/src/components/settings/VoiceSection.tsx'
    const src = readFileSync(new URL(url, import.meta.url), 'utf8')
    expect(src).not.toMatch(/useToast|toast\.|window\.|bridge\/|\bapi\./)
    expect(src).not.toMatch(/\/Users\//)
    expect(src).toContain('export const VoiceSection: (props: VoiceSectionProps) => JSX.Element')
  })
})
