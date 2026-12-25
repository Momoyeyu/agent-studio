import { Coffee } from 'lucide-react'
import { Field, Input, Switch } from '@/ui'

export const IdentityFields = ({
  nameId,
  emojiId,
  name,
  emoji,
  onNameChange,
  onEmojiChange,
}: {
  nameId: string
  emojiId: string
  name: string
  emoji: string
  onNameChange: (value: string) => void
  onEmojiChange: (value: string) => void
}) => (
  <div className="grid grid-cols-[1fr_128px] gap-3.5">
    <Field label="节点名称" htmlFor={nameId} required>
      <Input
        id={nameId}
        value={name}
        placeholder="worker"
        onChange={(e) => onNameChange(e.target.value)}
      />
    </Field>
    <Field label="Emoji" htmlFor={emojiId}>
      <Input
        id={emojiId}
        value={emoji}
        placeholder="可选"
        maxLength={8}
        onChange={(e) => onEmojiChange(e.target.value)}
      />
    </Field>
  </div>
)

export const KeepAwakeField = ({
  id,
  checked,
  disabled,
  onChange,
}: {
  id: string
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
}) => (
  <div className="flex items-center justify-between gap-4 rounded-[var(--as-radius-md)] border border-line bg-fill-1/50 px-3.5 py-2.5">
    <label
      htmlFor={id}
      className="flex cursor-default items-center gap-2 text-[13px] font-medium text-ink select-none"
    >
      <Coffee size={15} strokeWidth={1.75} aria-hidden="true" className="text-muted" />
      保持唤醒
    </label>
    <Switch
      id={id}
      data-testid="node-keep-awake"
      checked={checked}
      disabled={disabled}
      onCheckedChange={onChange}
    />
  </div>
)
