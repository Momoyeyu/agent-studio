import { ArrowUp, FolderOpen, Trash2 } from 'lucide-react'
import { useId, useState } from 'react'
import {
  Badge,
  Button,
  ErrorAlert,
  Field,
  formatErrorMessage,
  IconButton,
  Input,
  Modal,
} from '@/ui'
import type { Project } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'

export const ProjectDialog = ({
  open,
  onOpenChange,
  project,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  project?: Project
}) => {
  const formId = useId()
  const nameId = useId()
  const [name, setName] = useState(project?.name ?? '')
  const [directories, setDirectories] = useState(project?.directories ?? [])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const ime = useImeFormGuard(open)

  const pick = async () => {
    try {
      const res = await api.pickDirectory({ title: '添加项目目录' })
      if (res.canceled || !res.path) return
      const dir = res.path
      setDirectories((current) => [...new Set([...current, dir])])
      if (!name.trim()) setName(dir.split(/[\\/]/).filter(Boolean).at(-1) ?? '')
    } catch (err) {
      setError(formatErrorMessage(err))
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (ime.isBlocked() || !name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const input = { name: name.trim(), directories }
      if (project) await api.updateProject({ id: project.id, ...input })
      else await api.createProject(input)
      onOpenChange(false)
    } catch (err) {
      setError(formatErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      focusFormOnOpen
      onOpenChange={(next) => !busy && onOpenChange(next)}
      title={project ? '项目设置' : '新建项目'}
      description="组织任务与本地工作目录。"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={!name.trim()}>
            {project ? '保存' : '创建项目'}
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
        <Field label="绑定目录（可选）">
          <div className="space-y-2">
            {directories.length === 0 && (
              <p className="text-[12px] text-muted">纯元数据项目：新建任务默认使用独立工作区。</p>
            )}
            {directories.map((dir, index) => (
              <div
                key={dir}
                className="flex min-w-0 items-center gap-2 rounded-as-sm border border-line bg-fill-1 px-2 py-1.5"
              >
                <span className="min-w-0 flex-1 break-all font-mono text-[12px]" title={dir}>
                  {dir}
                </span>
                {index === 0 ? (
                  <Badge size="xs">主目录</Badge>
                ) : (
                  <IconButton
                    size="xs"
                    tooltip="设为主目录"
                    disabled={busy}
                    onClick={() =>
                      setDirectories((current) => [dir, ...current.filter((path) => path !== dir)])
                    }
                  >
                    <ArrowUp />
                  </IconButton>
                )}
                <IconButton
                  size="xs"
                  tooltip="移除目录"
                  disabled={busy}
                  onClick={() =>
                    setDirectories((current) => current.filter((path) => path !== dir))
                  }
                >
                  <Trash2 />
                </IconButton>
              </div>
            ))}
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void pick()}>
              <FolderOpen />
              添加目录
            </Button>
          </div>
        </Field>
        <ErrorAlert message={error} />
      </form>
    </Modal>
  )
}
