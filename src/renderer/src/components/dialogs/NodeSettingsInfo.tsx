import { Copy, FolderOpen } from 'lucide-react'
import { formatErrorMessage, IconButton, useCopy, useToast } from '@/ui'
import { resolveNodeDisplayConfig } from '../../../../shared/node-config.ts'
import { formatShortSessionId } from '../../../../shared/presets.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { resolveTopologyRole, topologyRoleLabel } from '../../node-settings-form.ts'

const InfoCell = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="min-w-0 space-y-1">
    <div className="text-[11.5px] text-faint select-none">{label}</div>
    <div className="flex min-w-0 items-center gap-1 text-[12.5px] text-ink">{children}</div>
  </div>
)

const openFolderLabel = (): string => {
  if (api.platform === 'win32') return '在文件资源管理器中打开'
  if (api.platform === 'darwin') return '在访达中打开'
  return '打开所在目录'
}

export const NodeSettingsInfo = ({
  node,
  presets,
  hasChildren,
}: {
  node: AgentNode
  presets: CommandPreset[]
  hasChildren: boolean
}) => {
  const { copy } = useCopy()
  const toast = useToast()
  const preset = presets.find((p) => p.id === node.preset_id)
  const display = resolveNodeDisplayConfig(node, preset, presets)
  const role = resolveTopologyRole(node, hasChildren)
  const folderLabel = openFolderLabel()

  const openFolder = () => {
    void api.openPath(node.cwd).catch((err) => toast.error(formatErrorMessage(err)))
  }

  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-[var(--as-radius-md)] border border-line bg-fill-1/50 px-3.5 py-3">
      <InfoCell label="角色（由组织拓扑决定）">
        <span>{topologyRoleLabel(role)}</span>
      </InfoCell>
      <InfoCell label="当前实际模型">
        <span className="truncate font-mono text-[12px]" title={display.model ?? undefined}>
          {display.model ?? '未检测到'}
        </span>
      </InfoCell>
      <InfoCell label="当前 Session ID">
        {display.sessionId ? (
          <>
            <span className="truncate font-mono text-[12px]" title={display.sessionId}>
              {formatShortSessionId(display.sessionId)}
            </span>
            <IconButton
              size="xs"
              tooltip={`复制完整 Session ID（${display.sessionId}）`}
              aria-label="复制 Session ID"
              onClick={() => void copy(display.sessionId ?? '', '已复制 Session ID')}
              className="h-5 w-5"
            >
              <Copy />
            </IconButton>
          </>
        ) : (
          <span className="text-muted">未绑定会话</span>
        )}
      </InfoCell>
      <InfoCell label="工作目录">
        <span className="truncate font-mono text-[11.5px] text-muted" title={node.cwd}>
          {node.cwd}
        </span>
        <IconButton
          size="xs"
          tooltip={folderLabel}
          aria-label={folderLabel}
          onClick={openFolder}
          className="h-5 w-5 shrink-0"
        >
          <FolderOpen />
        </IconButton>
      </InfoCell>
    </div>
  )
}
