import { Check, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { Button, cn, Switch, useToast } from '@/ui'
import type { SkillStatus } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'
import {
  formatSettingsError,
  isSkillStartupPromptEnabled,
  SKILL_PROMPT_DISMISSED_KEY,
  serializeSkillStartupPromptEnabled,
  shortenHomePath,
} from './settings-sections.ts'

const readStartupPromptEnabled = () => {
  try {
    return isSkillStartupPromptEnabled(window.localStorage.getItem(SKILL_PROMPT_DISMISSED_KEY))
  } catch {
    return true
  }
}

export interface GeneralSectionProps {
  skillStatus: SkillStatus | null
  onSkillStatusChange: (status: SkillStatus) => void
}

export const GeneralSection = ({ skillStatus, onSkillStatusChange }: GeneralSectionProps) => {
  const toast = useToast()
  const [installing, setInstalling] = useState(false)
  const [promptEnabled, setPromptEnabled] = useState(readStartupPromptEnabled)

  const installed = Boolean(skillStatus?.installed)
  const upToDate = Boolean(skillStatus?.up_to_date)
  const targets = skillStatus?.targets ?? []
  const installedSet = new Set(skillStatus?.installed_paths ?? [])

  const installSkill = async () => {
    if (installing) return
    setInstalling(true)
    try {
      await api.installSkill()
      const refreshed = await api.getSkillStatus()
      onSkillStatusChange(refreshed)
      toast.success('/agent-studio Skill 已全局安装到各 CLI')
    } catch (err) {
      toast.error(formatSettingsError(err))
    } finally {
      setInstalling(false)
    }
  }

  const toggleStartupPrompt = (enabled: boolean) => {
    setPromptEnabled(enabled)
    try {
      window.localStorage.setItem(
        SKILL_PROMPT_DISMISSED_KEY,
        serializeSkillStartupPromptEnabled(enabled)
      )
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }

  const statusBadge = !skillStatus ? (
    <span className="rounded-full bg-fill-2 px-2 py-0.5 text-[11px] font-medium text-muted">
      检测中…
    </span>
  ) : installed ? (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-[11px] font-medium',
        upToDate ? 'bg-success-soft text-success' : 'bg-fill-2 text-ink'
      )}
    >
      {upToDate ? '已全局安装' : '可更新'}
    </span>
  ) : (
    <span className="rounded-full bg-danger-soft px-2 py-0.5 text-[11px] font-medium text-danger">
      未完整安装
    </span>
  )

  return (
    <>
      <SettingGroup caption="全局协作 Skill">
        <SettingRow
          title="/agent-studio Skill"
          badge={statusBadge}
          description="将团队协作规范同步到各 CLI 的全局目录，Agent 即可在终端内使用 studio 命令招募、审查与汇报。"
          control={
            <Button
              variant={installed && upToDate ? 'secondary' : 'primary'}
              size="sm"
              loading={installing}
              onClick={() => void installSkill()}
            >
              {installed && upToDate ? <Check /> : <Sparkles />}
              {installed ? (upToDate ? '重新安装' : '更新 Skill') : '一键全局安装'}
            </Button>
          }
        />
      </SettingGroup>

      {targets.length > 0 && (
        <SettingGroup caption="全局安装路径">
          <div className="px-5 py-3">
            <ul className="space-y-1.5">
              {targets.map((target) => {
                const ok = installedSet.has(target)
                return (
                  <li key={target} className="flex items-center justify-between gap-3 py-0.5">
                    <code className="truncate font-mono text-[12px] text-ink/85" title={target}>
                      {shortenHomePath(target)}
                    </code>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
                        ok ? 'bg-success-soft text-success' : 'bg-fill-2 text-muted'
                      )}
                    >
                      {ok ? '已安装' : '待安装'}
                    </span>
                  </li>
                )
              })}
            </ul>
          </div>
        </SettingGroup>
      )}

      <SettingGroup caption="提醒">
        <SettingRow
          controlId="setting-skill-startup-prompt"
          title="启动时提醒安装全局 Skill"
          description="当检测到本机尚未完整安装 /agent-studio Skill 时，在应用启动后弹出安装提示。"
          control={
            <Switch
              id="setting-skill-startup-prompt"
              checked={promptEnabled}
              onCheckedChange={toggleStartupPrompt}
            />
          }
        />
      </SettingGroup>
    </>
  )
}
