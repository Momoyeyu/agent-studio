import { useMemo } from 'react'
import { ConfirmDialog, useToast } from '@/ui'
import type { AgentNode } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { collectSubtreeNodes, getManagedWorktreeNodes } from '../worktree-ui.ts'
import { DeleteWorktreeDialog } from './DeleteWorktreeDialog.tsx'

const previewChildNames = (children: AgentNode[]): string => {
  const names = children.map((child) => child.name)
  const preview = names.slice(0, 3).join('、')
  return names.length > 3 ? `${preview} 等` : preview
}

export const NodeDeleteDialog = ({
  node,
  allNodes,
  onClose,
}: {
  node: AgentNode
  allNodes: AgentNode[]
  onClose: () => void
}) => {
  const toast = useToast()
  const taskNodes = useMemo(
    () => allNodes.filter((item) => item.task_id === node.task_id),
    [allNodes, node.task_id]
  )
  const subtree = useMemo(
    () => collectSubtreeNodes(allNodes, node.task_id, node.id),
    [allNodes, node.task_id, node.id]
  )
  const managedNodes = useMemo(() => getManagedWorktreeNodes(subtree), [subtree])
  const children = useMemo(
    () => taskNodes.filter((item) => item.parent_id === node.id),
    [taskNodes, node.id]
  )

  if (taskNodes.length <= 1) {
    const description = `「${node.name}」是当前任务的唯一节点。删除最后一个节点将同时删除整个任务及其记录。`
    if (managedNodes.length > 0) {
      return (
        <DeleteWorktreeDialog
          title="删除最后一个节点并删除整个任务"
          description={description}
          taskId={node.task_id}
          managedNodes={managedNodes}
          onClose={onClose}
          onConfirm={async (cleanupWorktrees) => {
            await api.deleteTask(node.task_id, cleanupWorktrees)
            toast.success('已删除最后一个节点及所属任务')
          }}
        />
      )
    }
    return (
      <ConfirmDialog
        title="删除最后一个节点并删除整个任务"
        description={description}
        confirmLabel="删除整个任务"
        cancelLabel="取消"
        danger
        onClose={onClose}
        onConfirm={async () => {
          await api.deleteTask(node.task_id)
          toast.success('已删除最后一个节点及所属任务')
        }}
      />
    )
  }

  const description =
    children.length > 0
      ? `「${node.name}」包含 ${children.length} 个直接子节点（${previewChildNames(children)}），共 ${subtree.length} 个节点。删除它将同时停止并移除整个子树，不会删除工作目录中的文件。`
      : '将停止该节点并移除记录，不会删除工作目录中的文件。'
  const title = `删除 ${node.name}`

  if (managedNodes.length === 0) {
    return (
      <ConfirmDialog
        title={title}
        description={description}
        confirmLabel={children.length > 0 ? `删除全部 ${subtree.length} 个节点` : '删除'}
        cancelLabel="取消"
        danger
        onClose={onClose}
        onConfirm={async () => {
          await api.deleteNode(node.task_id, node.id, true)
          toast.success(`已删除 ${node.name}`)
        }}
      />
    )
  }
  return (
    <DeleteWorktreeDialog
      title={title}
      description={`${description} 其下有 Agent 使用独立 Git Worktree。`}
      taskId={node.task_id}
      managedNodes={managedNodes}
      onClose={onClose}
      onConfirm={async (cleanupWorktrees) => {
        await api.deleteNode(node.task_id, node.id, true, cleanupWorktrees)
        toast.success(`已删除 ${node.name}`)
      }}
    />
  )
}
