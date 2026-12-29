import { BUILTIN_PRESET_IDS, splitCommandLine } from '../../../../shared/presets.ts'
import type { CommandPreset, CommandPresetInput } from '../../../../shared/types.ts'

export interface AliasFormState {
  editingId: string | null
  id: string
  displayName: string
  basePresetId: string
  command: string
}

const quoteArg = (arg: string): string => {
  if (!arg) return '""'
  if (!/[\s"'\\]/.test(arg)) return arg
  return `"${arg.replace(/(["\\])/g, '\\$1')}"`
}

export const createEmptyAliasForm = (defaultBasePresetId = 'claude'): AliasFormState => ({
  editingId: null,
  id: '',
  displayName: '',
  basePresetId: defaultBasePresetId,
  command: '',
})

export const aliasFormFromPreset = (
  preset: Pick<CommandPreset, 'id' | 'display_name' | 'base_preset_id' | 'command' | 'args'>
): AliasFormState => ({
  editingId: preset.id,
  id: preset.id,
  displayName: preset.display_name,
  basePresetId: preset.base_preset_id ?? '',
  command: [quoteArg(preset.command), ...preset.args.map(quoteArg)].join(' '),
})

const normalizeAliasForm = (form: AliasFormState) => ({
  id: form.id.trim(),
  displayName: form.displayName.trim(),
  basePresetId: form.basePresetId,
  command: form.command.trim(),
})

export const isAliasFormDirty = (
  form: AliasFormState | null,
  baseline: AliasFormState | null
): boolean => {
  if (!form || !baseline) return false
  const a = normalizeAliasForm(form)
  const b = normalizeAliasForm(baseline)
  return (
    a.id !== b.id ||
    a.displayName !== b.displayName ||
    a.basePresetId !== b.basePresetId ||
    a.command !== b.command
  )
}

export type AliasFormValidation =
  | { ok: true; input: CommandPresetInput }
  | { ok: false; error: string }

export const validateAliasForm = (
  form: AliasFormState,
  presets: readonly Pick<CommandPreset, 'id' | 'is_builtin' | 'base_preset_id'>[]
): AliasFormValidation => {
  const id = form.id.trim()
  if (!id) return { ok: false, error: '请填写 Alias ID' }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) {
    return { ok: false, error: 'Alias ID 需以字母或数字开头，仅包含字母、数字、_ 或 -' }
  }
  if ((BUILTIN_PRESET_IDS as readonly string[]).includes(id)) {
    return { ok: false, error: `内置预设「${id}」为只读，请换一个 Alias ID` }
  }
  if (!form.editingId && presets.some((p) => p.id === id)) {
    return { ok: false, error: `Alias「${id}」已存在，可直接在列表中点击编辑` }
  }
  const [cmd, ...args] = splitCommandLine(form.command)
  if (!cmd) return { ok: false, error: '请填写启动命令' }

  const basePresetId = form.basePresetId || null
  if (basePresetId) {
    const base = presets.find((p) => p.id === basePresetId)
    if (!base || base.id === id || base.base_preset_id) {
      return { ok: false, error: `无效的继承预设：${basePresetId}` }
    }
  }

  return {
    ok: true,
    input: {
      id,
      display_name: form.displayName.trim() || id,
      base_preset_id: basePresetId,
      command: cmd,
      args,
    },
  }
}
