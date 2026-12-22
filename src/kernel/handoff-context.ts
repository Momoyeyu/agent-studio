import { resolve } from 'node:path'
import type { AgentNode, MessageDelivery } from '../shared/types.ts'
import { redactImageData } from './chat-parser-utils.ts'
import type { StudioDb } from './db.ts'
import { excerpt, type HandoffContext, type HandoffTurn } from './handoff-brief.ts'
import { isHandoffNoise } from './handoff-transcript.ts'

interface MessageExcerpt {
  id: string
  body: string
  from_node_id: string | null
  kind: string
  delivery: MessageDelivery
  created_at: number
}

// Fetch the opening assignment and newest changes separately. Reports can otherwise
// displace every request from the ordinary inbox window. Reading here never marks mail read.
const readMessages = (db: StudioDb, node: AgentNode): MessageExcerpt[] => {
  const read = (filter: string, order: 'ASC' | 'DESC', limit: number) =>
    db
      .prepare(
        `SELECT id, from_node_id, kind, delivery, created_at,
       CASE WHEN length(body) > 1600 THEN substr(body, 1, 1100) || ' … ' || substr(body, -450)
         ELSE body END AS body
       FROM messages WHERE task_id = ? AND to_node_id = ? AND ${filter}
       ORDER BY created_at ${order}, rowid ${order} LIMIT ?`
      )
      .all(node.task_id, node.id, limit) as unknown as MessageExcerpt[]
  const sends = "kind IN ('send', 'user') AND delivery != 'failed'"
  const messages = [
    ...read(sends, 'ASC', 1),
    ...read(sends, 'DESC', 3).reverse(),
    ...read("kind = 'report' AND delivery != 'failed'", 'DESC', 2).reverse(),
    ...read("kind = 'system' AND body LIKE '[Agent Studio %'", 'DESC', 1),
  ]
  return [...new Map(messages.map((m) => [m.id, m])).values()].sort(
    (a, b) => a.created_at - b.created_at
  )
}

export const getHandoffContext = (
  db: StudioDb,
  node: AgentNode,
  nextWorkspace: string,
  callerId?: string | null
): HandoffContext => {
  const team = db.listNodes(node.task_id)
  const names = new Map(team.map((member) => [member.id, member.name]))
  const identify = (id: string) => `${names.get(id) ?? 'Agent'} (${id})`
  const studio: HandoffTurn[] = []
  let previousBrief: string | undefined
  for (const message of readMessages(db, node)) {
    if (message.kind === 'system') {
      const match =
        /(?:^|\n)(?:Brief if needed: |- 交接摘要：)\x60([^\x60\n]+handoff\.md)\x60/.exec(
          message.body
        )
      if (match?.[1]) {
        const relativeToStorage = message.body.includes(
          '` under task.storage_dir (studio whoami --json)'
        )
        const base = relativeToStorage ? db.getTask(node.task_id)?.storage_dir : node.cwd
        if (base) previousBrief = resolve(base, match[1])
      }
      continue
    }
    const text = excerpt(redactImageData(message.body), 640)
    if (isHandoffNoise(text)) continue
    studio.push({
      kind: message.kind === 'report' ? 'report' : 'send',
      from: message.from_node_id ? identify(message.from_node_id) : 'desktop',
      text,
      at: message.created_at,
      delivery: message.delivery,
    })
  }
  return {
    status: node.status,
    workspace: node.cwd,
    nextWorkspace,
    parent: node.parent_id ? identify(node.parent_id) : undefined,
    children: team
      .filter((other) => other.parent_id === node.id)
      .map((child) => identify(child.id)),
    sender: callerId ? identify(callerId) : 'desktop',
    studio,
    previousBrief,
  }
}
