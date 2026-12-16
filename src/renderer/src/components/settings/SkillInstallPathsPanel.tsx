import { ChevronRight, Copy } from 'lucide-react'
import { useState } from 'react'
import { cn, IconButton, useCopy } from '@/ui'
import type { SkillStatus } from '../../../../shared/types.ts'
import {
  formatSkillHashLabel,
  groupSkillInstallTargets,
  type SkillInstallDirectoryRow,
  type SkillInstallDirectoryState,
  shortenHomePath,
} from './settings-sections.ts'

const STATE_LABELS: Record<SkillInstallDirectoryState, string> = {
  installed: '已安装',
  synced: '已同步',
  pending: '待安装',
  failed: '失败',
}

const stateToneClass = (state: SkillInstallDirectoryState): string => {
  if (state === 'failed') return 'text-danger'
  if (state === 'pending') return 'text-muted'
  return 'text-faint'
}

const CopyPathButton = ({ path, onCopy }: { path: string; onCopy: (path: string) => void }) => (
  <IconButton
    size="xs"
    tooltip="复制路径"
    aria-label="复制路径"
    onClick={() => onCopy(path)}
    className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
  >
    <Copy />
  </IconButton>
)

const DirectoryRow = ({
  row,
  onCopy,
}: {
  row: SkillInstallDirectoryRow
  onCopy: (path: string) => void
}) => (
  <li className="group flex h-7 items-center justify-between gap-3">
    <div className="flex min-w-0 flex-1 items-baseline gap-2">
      <code className="truncate font-mono text-[12px] text-muted" title={row.path}>
        {row.displayPath}
      </code>
      {row.label && <span className="shrink-0 text-[11px] text-faint">{row.label}</span>}
    </div>
    <div className="flex shrink-0 items-center gap-1.5">
      <span className={cn('text-[12px]', stateToneClass(row.state))}>
        {STATE_LABELS[row.state]}
      </span>
      <CopyPathButton path={row.path} onCopy={onCopy} />
    </div>
  </li>
)

const RawFileList = ({
  paths,
  homeDir,
  onCopy,
}: {
  paths: readonly string[]
  homeDir: string | null
  onCopy: (path: string) => void
}) => (
  <ul
    data-testid="skill-install-raw-list"
    className="mt-1.5 max-h-56 space-y-0.5 overflow-y-auto border-t border-line/60 pt-1.5"
  >
    {paths.map((path) => (
      <li key={path} className="group flex h-6 items-center justify-between gap-3">
        <code className="truncate font-mono text-[11px] text-muted" title={path}>
          {shortenHomePath(path, homeDir)}
        </code>
        <CopyPathButton path={path} onCopy={onCopy} />
      </li>
    ))}
  </ul>
)

export const SkillInstallPathsPanel = ({ skillStatus }: { skillStatus: SkillStatus | null }) => {
  const { copy } = useCopy()
  const [open, setOpen] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const summary = groupSkillInstallTargets(skillStatus)

  if (!skillStatus || summary.totalCount === 0) return null

  const copyPath = (path: string) => {
    void copy(path, `已复制路径：${path}`)
  }

  return (
    <div className="mt-1">
      <button
        type="button"
        aria-expanded={open}
        data-testid="skill-install-paths-toggle"
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex h-7 cursor-default items-center gap-1.5 rounded-[var(--as-radius-xs)] text-[12px] text-faint transition-colors outline-none hover:text-muted focus-visible:ring-2 focus-visible:ring-focus-ring"
      >
        <ChevronRight
          size={12}
          strokeWidth={1.75}
          aria-hidden="true"
          className={cn('transition-transform motion-reduce:transition-none', open && 'rotate-90')}
        />
        {open ? '收起安装位置' : `安装位置 · ${summary.totalCount} 个目录`}
      </button>
      {open && (
        <div
          data-testid="skill-install-paths-panel"
          className="mt-2 rounded-[var(--as-radius-sm)] border border-line bg-fill-1 px-3 py-2"
        >
          <ul className="space-y-0.5">
            {summary.directories.map((row) => (
              <DirectoryRow key={row.key} row={row} onCopy={copyPath} />
            ))}
            {summary.customGroup && (
              <li className={cn(summary.directories.length > 0 && 'pt-1')}>
                <div className="py-0.5 text-[11px] text-faint">{summary.customGroup.title}</div>
                <ul className="space-y-0.5 pl-3">
                  {summary.customGroup.rows.map((row) => (
                    <DirectoryRow key={row.key} row={row} onCopy={copyPath} />
                  ))}
                </ul>
              </li>
            )}
            {summary.cliRow && <DirectoryRow row={summary.cliRow} onCopy={copyPath} />}
          </ul>
          <div className="mt-1 flex items-center justify-between gap-3 pt-1 text-[11px] text-faint">
            <span className="truncate font-mono">
              {formatSkillHashLabel(skillStatus.skill_hash)}
            </span>
            <button
              type="button"
              aria-expanded={showRaw}
              data-testid="skill-install-raw-toggle"
              onClick={() => setShowRaw((prev) => !prev)}
              className="shrink-0 cursor-default rounded-[var(--as-radius-xs)] text-faint transition-colors outline-none hover:text-muted focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              {showRaw ? '收起完整文件清单' : '查看完整文件清单'}
            </button>
          </div>
          {showRaw && (
            <RawFileList paths={summary.rawPaths} homeDir={summary.homeDir} onCopy={copyPath} />
          )}
        </div>
      )}
    </div>
  )
}
