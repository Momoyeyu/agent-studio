import { SHORTCUT_REFERENCE_GROUPS } from '../../../../shared/keyboard-shortcuts.ts'
import { api } from '../../api.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'

export const TerminalSection = () => {
  const platformKey = api.platform === 'darwin' ? 'darwin' : 'win32'

  return (
    <>
      {SHORTCUT_REFERENCE_GROUPS.map((group) => (
        <SettingGroup key={group.id} caption={group.title}>
          {group.items.map((item) => (
            <SettingRow
              key={item.id}
              title={item.description}
              className="py-3.5"
              control={
                <kbd className="max-w-[300px] rounded-[var(--as-radius-xs)] border border-line bg-app px-2.5 py-1 text-right font-mono text-[12px] leading-relaxed text-ink/85">
                  {item.keys[platformKey]}
                </kbd>
              }
            />
          ))}
        </SettingGroup>
      ))}
    </>
  )
}
