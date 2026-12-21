import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const readSrc = (rel: string) => readFileSync(resolve(import.meta.dirname, '../..', rel), 'utf8')

describe('renderer CLI install-detection wiring contracts', () => {
  it('hides uninstalled presets in PresetPicker with an empty state, settings jump and refresh button', () => {
    const src = readSrc('src/renderer/src/components/dialogs/PresetPicker.tsx')
    expect(src).toContain('visiblePickerPresets(presets)')
    expect(src).toContain('data-testid="preset-picker-empty"')
    expect(src).toContain('未检测到已安装的 CLI')
    expect(src).toContain('前往设置安装')
    expect(src).toContain('onClick={onOpenPresetSettings}')
    expect(src).toContain('<PresetRefreshButton')
    expect(src).toContain('void refreshPresets()')
    expect(src).toContain('void forceRefresh()')
    for (const removed of [
      'aria-disabled',
      'data-installed',
      'UninstalledBadge',
      'PresetInstallDetail',
      '<Tooltip',
      'grayscale',
    ]) {
      expect(src, removed).not.toContain(removed)
    }
  })

  it('closes launch dialogs before opening Settings presets and keeps install guards + copyable errors', () => {
    for (const file of [
      'src/renderer/src/components/dialogs/RecruitDialog.tsx',
      'src/renderer/src/components/dialogs/TaskDialog.tsx',
    ]) {
      const src = readSrc(file)
      expect(src, file).toContain('config.presetInstallBlocked')
      expect(src, file).toContain('<CliInstallErrorAlert')
      expect(src, file).toContain('captureError(err)')
      expect(src, file).toContain('useInitialPresetSelection(')
      expect(src, file).toContain('pickInitialPresetId(presets')
      expect(src, file).toContain('onUserSelect: clearError')
      expect(src, file).toContain('onPresetChange={onPresetChange}')
      expect(src, file).toContain('closeAndOpenPresetSettings(')
      expect(src, file).toContain('closeDialogIfIdle(busy,')
    }
    const handoffForm = readSrc('src/renderer/src/components/dialogs/useHandoffForm.ts')
    expect(handoffForm).toContain('pickHandoffPresetId(presets, node.preset_id)')
    expect(handoffForm).toContain('useUntouchedHandoffPreset(')
    expect(handoffForm).toContain('markPresetTouched()')
    expect(handoffForm).toContain('presetInstallBlocked')
    expect(handoffForm).toContain('captureError(err)')
    const handoffDialog = readSrc('src/renderer/src/components/dialogs/HandoffDialog.tsx')
    expect(handoffDialog).toContain('closeDialogIfIdle(form.busy, onClose)')
    expect(handoffDialog).toContain('<PresetUnavailableNotice')
    const settings = readSrc('src/renderer/src/components/dialogs/NodeSettingsDialog.tsx')
    expect(settings).toContain('closeDialogIfIdle(form.busy, onClose)')
    expect(settings).toContain('restartAfter && config.presetInstallBlocked')
    expect(settings).toContain('canSave: Boolean(name.trim())')
    expect(settings).toContain('captureError(err)')
    expect(settings).toContain('onPresetChange={form.clearError}')
    expect(settings).toContain('<CliInstallErrorAlert')
    const launchFields = readSrc('src/renderer/src/components/dialogs/NodeSettingsLaunchFields.tsx')
    expect(launchFields).toContain('未安装，重启前请切换或前往设置安装')
    expect(launchFields).toContain('<PresetUnavailableNotice')
  })

  it('threads onOpenPresetSettings from useWorkspaceActions to every CLI dialog', () => {
    expect(readSrc('src/renderer/src/hooks/useWorkspaceActions.ts')).toContain(
      "openSettings('presets')"
    )
    expect(readSrc('src/renderer/src/components/WorkspaceContent.tsx')).toContain(
      'onOpenPresetSettings={actions.openPresetSettings}'
    )
    const dialogs = readSrc('src/renderer/src/components/WorkspaceDialogs.tsx')
    const openings = [
      ...dialogs.matchAll(/<(TaskDialog|RecruitDialog|HandoffDialog|NodeSettingsDialog)\b/g),
    ]
    expect(openings.map((m) => m[1]).sort()).toEqual([
      'HandoffDialog',
      'NodeSettingsDialog',
      'RecruitDialog',
      'RecruitDialog',
      'TaskDialog',
    ])
    for (const [index, match] of openings.entries()) {
      const start = match.index ?? 0
      const end = openings[index + 1]?.index ?? dialogs.length
      expect(dialogs.slice(start, end), match[1]).toContain(
        'onOpenPresetSettings={onOpenPresetSettings}'
      )
    }
  })

  it('routes toast-only launch failures through reportLaunchError', () => {
    for (const file of [
      'src/renderer/src/hooks/useWorkspaceActions.ts',
      'src/renderer/src/hooks/useAutoStartSelectedNode.ts',
      'src/renderer/src/hooks/useNodeLifecycleActions.ts',
      'src/renderer/src/components/NodeActions.tsx',
      'src/renderer/src/components/dialogs/HandoffDetailDialog.tsx',
    ]) {
      expect(readSrc(file), file).toContain('reportLaunchError(')
    }
  })

  it('renders clean Settings rows with one-click install/update and a failure panel, without grey badges', () => {
    const rows = readSrc('src/renderer/src/components/settings/PresetRows.tsx')
    for (const removed of ['UninstalledBadge', 'InstallHintLine', 'grayscale', 'opacity-75']) {
      expect(rows, removed).not.toContain(removed)
    }
    expect(rows).toContain(
      'resolveCliInstallButtonState(preset.installed, installJob, installPending)'
    )
    expect(rows).toContain('loading={button.loading}')
    expect(rows).toContain('<Download />')
    expect(rows).toContain('<RotateCw />')
    expect(rows).toContain("installJob?.status === 'failed'")
    expect(rows).toContain('查看输出末尾')
    expect(rows).toContain('resolveManualInstallCommand(job, preset)')
    expect(rows).toContain('<InstallHintCopyRow hint={manualHint} />')
    expect(rows).toContain('重试')
    expect(rows).toContain('关闭')
    const section = readSrc('src/renderer/src/components/settings/PresetsSection.tsx')
    expect(section).toContain('useCliInstallJobs()')
    expect(section).toContain('installJob={jobsByPreset[preset.id]}')
    expect(section).toContain('installPending={pendingPresetIds.has(preset.id)}')
    expect(section).toContain('if (active) void refreshPresets()')
    expect(section).toContain('void forceRefresh()')
    expect(section).toContain('重新检测')
    expect(readSrc('src/renderer/src/components/settings/SettingsView.tsx')).toContain(
      "active={section === 'presets'}"
    )
    const hint = readSrc('src/renderer/src/components/PresetInstallHint.tsx')
    expect(hint).not.toContain('UninstalledBadge')
    expect(hint).toContain('aria-disabled={refreshing || undefined}')
    expect(hint).toContain('aria-busy={refreshing || undefined}')
    expect(hint).not.toContain('disabled={refreshing}')
  })
})
