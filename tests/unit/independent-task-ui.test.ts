import { describe, expect, it } from 'vitest'
import { resolveRecruitWorktreeInput } from '../../src/renderer/src/components/worktree-ui.ts'
import { buildHandoffSubmit } from '../../src/renderer/src/handoff-form.ts'
import {
  mergeProjectReports,
  reportsScopeStorageKey,
} from '../../src/renderer/src/reports-types.ts'
import {
  createEmptySelectionMemory,
  parseSelectionMemory,
  pruneSelectionMemory,
  rememberNodeForTask,
  rememberTaskForProject,
  resolveProjectSelection,
  serializeSelectionMemory,
} from '../../src/renderer/src/selection-memory.ts'
import {
  extractClipboardPaths,
  resolveTaskLegacyRoot,
} from '../../src/renderer/src/task-storage-path.ts'
import {
  buildProjectAttentionMap,
  summarizeTaskAttention,
} from '../../src/renderer/src/workspace-badges.ts'
import type { AgentNode, Project, Task, UserReport } from '../../src/shared/types.ts'

describe('independent task UI contracts', () => {
  const task = {
    id: 'inbox',
    project_id: null,
    root_node_id: 'root',
    storage_dir: '/old/.agent-studio/tasks/inbox',
  } as Task
  const root = { id: 'root', task_id: task.id, parent_id: null } as AgentNode
  const worker = { id: 'worker', task_id: task.id, parent_id: root.id } as AgentNode
  const tasks = [task, { ...task, id: 'project', project_id: 'p', root_node_id: 'p-node' }]
  it('remembers independent task selections without storing a fake project id', () => {
    const memory = rememberNodeForTask(
      rememberTaskForProject(createEmptySelectionMemory(), null, task.id),
      task.id,
      worker.id
    )
    const parsed = parseSelectionMemory(serializeSelectionMemory(memory))
    expect(resolveProjectSelection(null, tasks, [root, worker], parsed)).toEqual({
      projectId: null,
      taskId: 'inbox',
      nodeId: 'worker',
    })
    expect(pruneSelectionMemory(parsed, [], tasks, [root, worker])).toEqual(parsed)
    const moved = [{ ...task, project_id: 'p' }]
    expect(
      pruneSelectionMemory(parsed, [{ id: 'p' }], moved, [root, worker]).lastIndependentTask
    ).toBeUndefined()
    expect(
      pruneSelectionMemory(parsed, [{ id: 'p' }], moved, [root, worker]).lastNodeByTask.inbox
    ).toBe('worker')
  })

  it('aggregates unread and decisions in the real independent bucket and scopes report memory independently', () => {
    const summaries = new Map(
      tasks.map((entry) => [
        entry.id,
        summarizeTaskAttention([], {}, entry.project_id === null ? 3 : 9),
      ])
    )
    const buckets = buildProjectAttentionMap([{ id: 'p' } as Project], tasks, summaries)
    expect(buckets.get(null)?.unreadCount).toBe(3)
    expect(buckets.get('p')?.unreadCount).toBe(9)
    expect(reportsScopeStorageKey(null)).not.toBe(reportsScopeStorageKey('null'))
    const report = {
      node_id: 'root',
      node_name: 'root',
      preset_id: null,
      emoji: null,
      title: null,
      body: 'report',
      node_role: 'leader',
    } satisfies Omit<UserReport, 'id' | 'task_id' | 'created_at'>
    const reports = mergeProjectReports(
      {
        inbox: [{ ...report, id: 'r1', task_id: 'inbox', created_at: 1 }],
        project: [{ ...report, id: 'r2', task_id: 'project', created_at: 2 }],
      },
      tasks.filter(({ project_id }) => project_id === null).map(({ id }) => id)
    )
    expect(reports.map(({ id }) => id)).toEqual(['r1'])
  })

  it('resolves old clipboard previews against immutable storage and keeps new absolute paths', () => {
    const legacyRoot = resolveTaskLegacyRoot(task, { root_dir: '/new' } as Project)
    expect(legacyRoot).toBe('/old')
    const legacy = '.agent-studio/tasks/inbox/clipboard/20261220-090000-abcd1234.png'
    const absolute = '/fixture home/tasks/inbox/clipboard/20261220-090001-abcdef12.png'
    const text = `look\n图片 1: @${legacy}\n图片 2: @"${absolute}"`
    const scope = { taskId: task.id, storageDir: '/trusted/tasks/inbox', legacyRoot }
    expect(extractClipboardPaths(text, scope)).toEqual([
      '/trusted/tasks/inbox/clipboard/20261220-090000-abcd1234.png',
      '/trusted/tasks/inbox/clipboard/20261220-090001-abcdef12.png',
    ])
    expect(extractClipboardPaths(text, { ...scope, storageDir: null })).toEqual([`/old/${legacy}`])
    expect(
      extractClipboardPaths('/other/tasks/another/clipboard/20261220-090000-abcd1234.png', scope)
    ).toEqual([])
    const windows = String.raw`@"C:\workspace\tasks\inbox\clipboard\20261220-090001-abcdef12.png"`
    expect(
      extractClipboardPaths(windows, { ...scope, storageDir: 'D:\\trusted\\tasks\\inbox' })
    ).toEqual(['D:\\trusted\\tasks\\inbox/clipboard/20261220-090001-abcdef12.png'])
    expect(
      extractClipboardPaths(
        '/other/private.png /unsafe/tasks/inbox/clipboard/../../secret.png /unsafe/tasks/inbox/clipboard/20261220-090001-abcdef12.png.exe',
        scope
      )
    ).toEqual([])
    expect(extractClipboardPaths(absolute, { ...scope, storageDir: null })).toEqual([])
    expect(resolveTaskLegacyRoot({ ...task, storage_dir: '/new/tasks/inbox' }, null)).toBeNull()
  })

  it('sends a handoff cwd only when a target directory has actually been chosen', () => {
    const input = { presetId: 'claude', model: '', sessionId: '', note: 'continue' }
    expect(buildHandoffSubmit(input)).not.toHaveProperty('cwd')
    expect(buildHandoffSubmit({ ...input, cwd: '/directory-b' })).toMatchObject({
      cwd: '/directory-b',
      session_id: null,
      handoff: true,
    })
  })

  it('recruits a worktree from the selected non-primary repository without passing cwd', () => {
    expect(resolveRecruitWorktreeInput(true, 'feature', '/other/repo')).toEqual({
      worktree: true,
      worktree_base: 'feature',
      worktree_repo_root: '/other/repo',
    })
    expect(resolveRecruitWorktreeInput(false, 'feature', '/other/repo')).toEqual({
      worktree: false,
      worktree_base: null,
      cwd: '/other/repo',
    })
  })
})
