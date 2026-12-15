export type DiffMode = 'workspace' | 'base'

export type DiffFileStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted'

export interface NodeDiffFileSummary {
  path: string
  old_path?: string | null
  status: DiffFileStatus
  added: number
  deleted: number
  binary: boolean
  untracked: boolean
  too_large?: boolean
}

export interface NodeDiffSummary {
  node_id: string
  cwd: string
  is_git_repo: boolean
  mode: DiffMode
  can_compare_base: boolean
  branch: string | null
  base_ref: string | null
  head_sha: string | null
  files: NodeDiffFileSummary[]
  total_added: number
  total_deleted: number
  pr_url: string | null
  cached_at: number
  stale?: boolean
  error?: string
}

export interface NodeDiffFilePatch {
  node_id: string
  path: string
  old_path?: string | null
  status: DiffFileStatus
  patch: string
  binary: boolean
  too_large: boolean
  truncated: boolean
  added: number
  deleted: number
}

export type DiffCommentSide = 'right' | 'left'

export interface DiffCommentDraft {
  id: string
  path: string
  side: DiffCommentSide
  start_line: number
  end_line: number
  hunk_header: string
  excerpt: string
  body: string
  stale?: boolean
}

export type NodeViewKind = 'terminal' | 'chat'

export type NodeViewMap = Record<string, NodeViewKind>
