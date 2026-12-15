import type { DiffMode, NodeDiffFilePatch, NodeDiffSummary } from '../shared/types.ts'
import type { StudioService } from './service.ts'

export class NodeDiffService {
  constructor(private readonly service: StudioService) {}

  async summary(
    nodeId: string,
    mode: DiffMode = 'workspace',
    _force = false
  ): Promise<NodeDiffSummary> {
    const node = this.service.requireNode(nodeId)
    return {
      node_id: node.id,
      cwd: node.cwd,
      is_git_repo: false,
      mode,
      can_compare_base: Boolean(node.worktree_base),
      branch: null,
      base_ref: node.worktree_base ?? null,
      head_sha: null,
      files: [],
      total_added: 0,
      total_deleted: 0,
      pr_url: null,
      cached_at: Date.now(),
    }
  }

  async filePatch(
    nodeId: string,
    path: string,
    _mode: DiffMode = 'workspace'
  ): Promise<NodeDiffFilePatch> {
    this.service.requireNode(nodeId)
    return {
      node_id: nodeId,
      path,
      status: 'modified',
      patch: '',
      binary: false,
      too_large: false,
      truncated: false,
      added: 0,
      deleted: 0,
    }
  }
}
