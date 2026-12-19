import { FolderOpen } from 'lucide-react'
import { useId, useState } from 'react'
import { Button, ErrorAlert, Field, formatErrorMessage, Input, Modal } from '@/ui'
import { api } from '../../api.ts'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'

export const ProjectDialog = ({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
}) => {
  const formId = useId()
  const nameId = useId()
  const dirId = useId()
  const [name, setName] = useState('')
  const [dir, setDir] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const ime = useImeFormGuard(open)

  const pick = async () => {
    const res = await api.pickDirectory({ title: '选择项目根目录' })
    if (!res.canceled && res.path) {
      setDir(res.path)
      if (!name) setName(res.path.split('/').filter(Boolean).at(-1) ?? '')
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (ime.isBlocked() || !name.trim() || !dir) return
    setBusy(true)
    setError('')
    try {
      await api.createProject({ name: name.trim(), root_dir: dir })
      onOpenChange(false)
      setName('')
      setDir('')
    } catch (err) {
      setError(formatErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="新建项目"
      description="关联一个本地目录以组织 Agent 团队与任务。"
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={!name.trim() || !dir}>
            创建项目
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} {...ime.formProps} className="space-y-4">
        <Field label="项目名称" htmlFor={nameId} required>
          <Input
            id={nameId}
            placeholder="项目名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="根目录" htmlFor={dirId} required>
          <div className="flex gap-2.5">
            <Input
              id={dirId}
              placeholder="项目根目录"
              value={dir}
              onChange={(e) => setDir(e.target.value)}
            />
            <Button variant="secondary" onClick={() => void pick()} aria-label="选择目录">
              <FolderOpen />
              浏览
            </Button>
          </div>
        </Field>
        <ErrorAlert message={error} />
      </form>
    </Modal>
  )
}
