import { Button, SegmentedControl, Switch } from '@/ui'
import type { AppTheme } from '../../theme.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'

export interface AppearanceSectionProps {
  theme: AppTheme
  onThemeChange: (theme: AppTheme) => void
  reportsPanelOpen: boolean
  onReportsPanelOpenChange: (open: boolean) => void
  onResetLayout: () => void
}

export const AppearanceSection = ({
  theme,
  onThemeChange,
  reportsPanelOpen,
  onReportsPanelOpenChange,
  onResetLayout,
}: AppearanceSectionProps) => (
  <>
    <SettingGroup caption="主题">
      <SettingRow
        title="界面主题"
        description="切换工作台与终端的深色或浅色配色，立即生效。"
        control={
          <SegmentedControl
            size="sm"
            aria-label="界面主题"
            options={[
              { value: 'dark', label: '深色' },
              { value: 'light', label: '浅色' },
            ]}
            value={theme}
            onChange={(value) => onThemeChange(value === 'light' ? 'light' : 'dark')}
            className="w-[164px]"
          />
        }
      />
    </SettingGroup>

    <SettingGroup caption="面板布局">
      <SettingRow
        controlId="setting-reports-panel-open"
        title="展开右侧「关键结果」面板"
        description="在任务工作区右侧展示 Agent 通过 studio report --user 提交的关键结果卡片。"
        control={
          <Switch
            id="setting-reports-panel-open"
            checked={reportsPanelOpen}
            onCheckedChange={onReportsPanelOpenChange}
          />
        }
      />
      <SettingRow
        title="重置面板宽度"
        description="将左侧组织树与右侧关键结果面板恢复为默认宽度。"
        control={
          <Button variant="secondary" size="sm" onClick={onResetLayout}>
            恢复默认宽度
          </Button>
        }
      />
    </SettingGroup>
  </>
)
