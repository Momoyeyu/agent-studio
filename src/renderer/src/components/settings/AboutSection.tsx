import { useEffect, useState } from 'react'
import { Badge, cn } from '@/ui'
import { classifyExternalUrl } from '../../../../shared/ipc.ts'
import type { AppInfo } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import {
  BETA_BADGE_LABEL,
  BETA_BADGE_TOOLTIP,
  resolveAboutIdentity,
} from '../../release-identity-ui.ts'
import { BrandMark } from '../icons.tsx'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'

const PLATFORM_LABEL: Record<string, string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
}

const REPO_URL = 'https://github.com/Momoyeyu/agent-studio'

export interface AboutSectionProps {
  kernelReady: boolean
}

export const AboutSection = ({ kernelReady }: AboutSectionProps) => {
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null)

  useEffect(() => {
    let cancelled = false
    void api
      .getAppInfo()
      .then((info) => {
        if (!cancelled && info?.version) setAppInfo(info)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const openLink = (url: string) => {
    if (!classifyExternalUrl(url)) return
    void api.openExternal(url).catch(() => undefined)
  }

  const platformLabel = PLATFORM_LABEL[api.platform] ?? api.platform
  const identity = resolveAboutIdentity(appInfo)

  return (
    <>
      <SettingGroup caption={identity.appName}>
        <div className="flex items-start gap-4 px-5 py-5">
          <BrandMark size={44} className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-[16px] font-semibold tracking-tight text-ink">
                {identity.appName}
              </span>
              <Badge mono className="text-[11.5px]">
                {identity.versionLabel ?? '…'}
              </Badge>
              {identity.isBeta && (
                <Badge
                  tone="warning"
                  data-testid="about-beta-badge"
                  title={BETA_BADGE_TOOLTIP}
                  className="border border-warning/30 bg-warning/10"
                >
                  {BETA_BADGE_LABEL}
                </Badge>
              )}
              <Badge surface="fill-1">MIT License</Badge>
            </div>
            <p className="mt-1.5 text-[13px] leading-relaxed text-muted">
              面向多 CLI Agent 团队的本地桌面工作台。零启动 Prompt
              注入，所有任务数据与会话记录均保存在本机。
            </p>
          </div>
        </div>
      </SettingGroup>

      <SettingGroup caption="运行环境">
        <SettingRow
          title="运行平台"
          control={<span className="text-[13px] text-muted">{platformLabel}</span>}
        />
        <SettingRow
          title="本地内核"
          description="项目数据、终端 PTY 与会话恢复由内置本地内核进程管理。"
          control={
            <span className="inline-flex items-center gap-2 text-[13px] text-muted">
              <span
                aria-hidden="true"
                className={cn(
                  'h-2 w-2 rounded-full',
                  kernelReady
                    ? 'bg-success'
                    : 'bg-starting will-change-opacity motion-safe:animate-status-pulse'
                )}
              />
              {kernelReady ? '已同步' : '正在连接…'}
            </span>
          }
        />
      </SettingGroup>

      <SettingGroup caption="链接与反馈">
        <SettingRow
          title="GitHub 仓库"
          onClick={() => openLink(REPO_URL)}
          control={<span className="text-[13px] text-muted">Momoyeyu/agent-studio</span>}
        />
        <SettingRow
          title="问题反馈"
          description="遇到问题或有功能建议，欢迎在 GitHub Issues 中告诉我们。"
          onClick={() => openLink(`${REPO_URL}/issues`)}
          control={<span className="text-[13px] text-muted">提交 Issue</span>}
        />
        <SettingRow
          title="开源许可"
          onClick={() => openLink(`${REPO_URL}/blob/master/LICENSE`)}
          control={<span className="text-[13px] text-muted">MIT License</span>}
        />
      </SettingGroup>
    </>
  )
}
