import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const readSrc = (rel: string) => readFileSync(resolve(import.meta.dirname, '../..', rel), 'utf8')

describe('renderer CLI install-detection wiring contracts', () => {
  it('wires PresetPicker disabled state, badge, tooltip, pinned copy bar, roving skip and refresh', () => {
    const src = readSrc('src/renderer/src/components/dialogs/PresetPicker.tsx')
    expect(src).toContain('aria-disabled={!installed || undefined}')
    expect(src).toContain("data-installed={installed ? undefined : 'false'}")
    expect(src).toContain('findNextSelectablePresetId(')
    expect(src).toContain('<UninstalledBadge />')
    expect(src).toContain('<Tooltip')
    expect(src).toContain('<InstallHintCopyRow')
    expect(src).toContain('key={detailPreset.id}')
    expect(src).toContain('role="status"')
    expect(src).toContain('<PresetRefreshButton')
    expect(src).toContain('void refreshPresets()')
    expect(src).toContain('void forceRefresh()')
  })

  it('blocks uninstalled submissions, clears stale errors on preset change, and renders copyable install errors', () => {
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
      expect(src, file).toContain('markTouched()')
      expect(src, file).toContain('onPresetChange={handlePresetChange}')
    }
    const handoffForm = readSrc('src/renderer/src/components/dialogs/useHandoffForm.ts')
    expect(handoffForm).toContain('presetInstallBlocked')
    expect(handoffForm).toContain('captureError(err)')
    expect(handoffForm).toContain('orderPresetsForPicker(presets)[0]')
    expect(readSrc('src/renderer/src/components/dialogs/HandoffDialog.tsx')).toContain(
      '<CliInstallErrorAlert'
    )
    const settings = readSrc('src/renderer/src/components/dialogs/NodeSettingsDialog.tsx')
    expect(settings).toContain('restartAfter && config.presetInstallBlocked')
    expect(settings).toContain('<CliInstallErrorAlert')
    expect(settings).toContain('onPresetChange={form.clearError}')
    expect(readSrc('src/renderer/src/components/dialogs/LaunchConfigFields.tsx')).toContain(
      'orderPresetsForPicker(presets)[0]'
    )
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

  it('shows uninstalled badges, copyable install hints and a tab-scoped refresh button in Settings', () => {
    const section = readSrc('src/renderer/src/components/settings/PresetsSection.tsx')
    expect(section).toContain('if (active) void refreshPresets()')
    expect(section).toContain('void forceRefresh()')
    expect(section).toContain('重新检测')
    expect(readSrc('src/renderer/src/components/settings/SettingsView.tsx')).toContain(
      "active={section === 'presets'}"
    )
    const rows = readSrc('src/renderer/src/components/settings/PresetRows.tsx')
    expect(rows.match(/<UninstalledBadge \/>/g)).toHaveLength(2)
    expect(rows.match(/<InstallHintLine hint=\{hint\} \/>/g)).toHaveLength(2)
  })

  it('keeps refresh controls focusable (aria-disabled) while probing', () => {
    const hint = readSrc('src/renderer/src/components/PresetInstallHint.tsx')
    expect(hint).toContain('aria-disabled={refreshing || undefined}')
    expect(hint).toContain('aria-busy={refreshing || undefined}')
    expect(hint).not.toContain('disabled={refreshing}')
  })
})
