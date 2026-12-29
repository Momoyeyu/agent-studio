import { PanelLeft } from 'lucide-react'
import { IconButton, SegmentedControl } from '@/ui'
import type { DiffMode, NodeDiffSummary } from '../../../../shared/diff-types.ts'

export const DiffScopeControls = ({
  mode,
  summary,
  onModeChange,
  files,
}: {
  mode: DiffMode
  summary: NodeDiffSummary | null
  onModeChange: (mode: DiffMode) => void
  files?: { id: string; visible: boolean; onToggle: () => void }
}) => {
  const filesLabel = files?.visible ? '收起文件列表' : '展开文件列表'
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2">
      {files && Boolean(summary?.files.length) && (
        <IconButton
          size="sm"
          tooltip={filesLabel}
          aria-label={filesLabel}
          aria-expanded={files.visible}
          aria-controls={files.id}
          onClick={files.onToggle}
        >
          <PanelLeft />
        </IconButton>
      )}
      <SegmentedControl
        size="sm"
        aria-label="Diff 对比范围"
        value={mode}
        onChange={(value) => onModeChange(value === 'base' ? 'base' : 'workspace')}
        options={[
          { value: 'workspace', label: '工作区改动' },
          {
            value: 'base',
            label: '相对基准分支',
            disabled: summary ? !summary.can_compare_base : false,
            title:
              summary?.can_compare_base === false ? '当前目录未检测到可对比的基准分支' : undefined,
          },
        ]}
      />
      {mode === 'base' && summary?.base_ref && (
        <span className="truncate font-mono text-[11.5px] text-faint select-text">
          基准：{summary.base_ref}
        </span>
      )}
    </div>
  )
}
