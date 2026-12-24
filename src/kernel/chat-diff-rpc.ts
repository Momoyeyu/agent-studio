import type { DiffMode } from '../shared/diff-types.ts'
import { ChatTimelineService } from './chat-timeline.ts'
import { NodeDiffService } from './node-diff.ts'
import { listFilesInDirectory } from './node-files.ts'
import { getNodeViews, setNodeView } from './node-views.ts'
import { master, type RpcHandler } from './rpc-helpers.ts'
import type { StudioService } from './service.ts'

const timelines = new WeakMap<StudioService, ChatTimelineService>()
const diffs = new WeakMap<StudioService, NodeDiffService>()

const parseDiffMode = (value: unknown): DiffMode => (value === 'base' ? 'base' : 'workspace')
const optionalPositiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined

export const getChatTimeline = (
  service: StudioService,
  broadcast: ConstructorParameters<typeof ChatTimelineService>[1]
): ChatTimelineService => {
  let instance = timelines.get(service)
  if (!instance) {
    instance = new ChatTimelineService(service, broadcast)
    timelines.set(service, instance)
  }
  return instance
}

export const getNodeDiff = (service: StudioService): NodeDiffService => {
  let instance = diffs.get(service)
  if (!instance) {
    instance = new NodeDiffService(service)
    diffs.set(service, instance)
  }
  return instance
}

export const disposeInspectionServices = (service: StudioService): void => {
  timelines.get(service)?.dispose()
  timelines.delete(service)
  diffs.delete(service)
}

export const inspectionRoutes: Record<string, RpcHandler> = {
  'nodeViews.get': master((_body, { service }) => getNodeViews(service.db)),
  'nodeViews.update': master((body, { service }) => {
    const nodeId = String(body.node_id ?? '')
    service.requireNode(nodeId)
    const view = body.view === 'chat' || body.view === 'terminal' ? body.view : null
    return setNodeView(service.db, nodeId, view)
  }),
  'chat.subscribe': master((body, { service, broadcast }) =>
    getChatTimeline(service, broadcast).subscribe(String(body.node_id ?? ''))
  ),
  'chat.unsubscribe': master((body, { service, broadcast }) =>
    getChatTimeline(service, broadcast).unsubscribe(String(body.node_id ?? ''))
  ),
  'chat.history': master((body, { service, broadcast }) =>
    getChatTimeline(service, broadcast).history(
      String(body.node_id ?? ''),
      optionalPositiveInt(body.before_seq),
      optionalPositiveInt(body.limit)
    )
  ),
  'node.diffSummary': master((body, { service }) =>
    getNodeDiff(service).summary(
      String(body.node_id ?? ''),
      parseDiffMode(body.mode),
      body.force === true
    )
  ),
  'node.diffFile': master((body, { service }) =>
    getNodeDiff(service).filePatch(
      String(body.node_id ?? ''),
      String(body.path ?? ''),
      parseDiffMode(body.mode)
    )
  ),
  'node.listFiles': master((body, { service }) =>
    listFilesInDirectory(service.requireNode(String(body.node_id ?? '')).cwd, {
      force: body.force === true,
    })
  ),
}
