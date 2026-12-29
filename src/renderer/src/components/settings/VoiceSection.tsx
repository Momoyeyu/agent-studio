import { AudioLines } from 'lucide-react'
import type { JSX } from 'react'
import { useEffect, useRef, useState } from 'react'
import { Badge, Button, formatErrorMessage, Switch } from '@/ui'
import type { VoiceSettingsView } from '../../../../shared/voice-polish.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'

export interface VoiceSectionProps {
  settings: VoiceSettingsView
  loaded: boolean
  /** Rejects when the kernel refuses (e.g. BYOK not configured); revert local state on reject. */
  onPolishEnabledChange: (enabled: boolean) => Promise<void>
  onOpenLlmSettings: () => void
}

const POLISH_ACTIVE_PRIVACY =
  '润色生效时，仅将识别出的文字（不含音频）发送到你配置的模型服务进行整理，音频始终留在本机。'
const POLISH_INACTIVE_PRIVACY = '当前未启用文本润色，所有识别和文本都留在本机，不会发送到模型服务。'

export const VoiceSection: (props: VoiceSectionProps) => JSX.Element = ({
  settings,
  loaded,
  onPolishEnabledChange,
  onOpenLlmSettings,
}) => {
  const [optimisticChecked, setOptimisticChecked] = useState<boolean | null>(null)
  const [isPending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const onChangeRef = useRef(onPolishEnabledChange)
  const mountedRef = useRef(true)
  const pendingRef = useRef(false)
  const gateRef = useRef({ active: settings.polish_active, configured: settings.llm_configured })
  onChangeRef.current = onPolishEnabledChange

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const prev = gateRef.current
    if (prev.active === settings.polish_active && prev.configured === settings.llm_configured)
      return
    gateRef.current = { active: settings.polish_active, configured: settings.llm_configured }
    setOptimisticChecked(null)
    setError(null)
  }, [settings.polish_active, settings.llm_configured])

  const isEnabledGateOpen = settings.llm_configured
  const shownChecked =
    isEnabledGateOpen &&
    (isPending && optimisticChecked !== null ? optimisticChecked : settings.polish_active)
  const privacyText =
    isEnabledGateOpen && settings.polish_active ? POLISH_ACTIVE_PRIVACY : POLISH_INACTIVE_PRIVACY

  const handlePolishChange = async (next: boolean): Promise<void> => {
    if (!loaded || !isEnabledGateOpen || pendingRef.current) return
    pendingRef.current = true
    setOptimisticChecked(next)
    setPending(true)
    setError(null)
    try {
      await onChangeRef.current(next)
    } catch (err) {
      if (mountedRef.current) setError(formatErrorMessage(err))
    } finally {
      pendingRef.current = false
      if (mountedRef.current) {
        setOptimisticChecked(null)
        setPending(false)
      }
    }
  }

  return (
    <>
      <SettingGroup caption="本地识别">
        <SettingRow
          title={
            <span data-testid="setting-voice-local-asr" className="inline-flex items-center gap-2">
              <AudioLines size={16} strokeWidth={1.75} className="text-muted" aria-hidden="true" />
              本地离线语音识别
            </span>
          }
          badge={<Badge tone="neutral">本机运行</Badge>}
          description="使用本机 SenseVoice 模型离线识别，音频始终留在本机。"
        />
      </SettingGroup>

      <SettingGroup caption="文本润色">
        <SettingRow
          controlId="setting-voice-polish"
          title="润色识别结果"
          description="在本地离线识别后，调用模型服务整理识别文本"
          control={
            <Switch
              id="setting-voice-polish"
              data-testid="setting-voice-polish"
              checked={shownChecked}
              disabled={!loaded || isPending || !isEnabledGateOpen}
              onCheckedChange={(next) => void handlePolishChange(next)}
            />
          }
        >
          <div className="mt-2.5 space-y-2">
            <p
              data-testid="setting-voice-privacy"
              className="text-[12.5px] leading-relaxed text-muted"
            >
              {privacyText}
            </p>
            {!isEnabledGateOpen && (
              <div>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="setting-voice-open-llm"
                  className="-ml-3.5"
                  onClick={onOpenLlmSettings}
                >
                  需要先在「模型服务」中配置 API →
                </Button>
              </div>
            )}
            {error && (
              <p
                role="alert"
                data-testid="setting-voice-polish-error"
                className="text-[12.5px] text-danger"
              >
                {error}
              </p>
            )}
          </div>
        </SettingRow>
      </SettingGroup>
    </>
  )
}
