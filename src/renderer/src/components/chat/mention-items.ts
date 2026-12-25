import {
  type FileReference,
  type FolderReference,
  type ImageReference,
  imageRefLabel,
  type NodeReference,
  type ReferenceKind,
  type ReferenceTarget,
} from '../../reference-tokens.ts'
import { type NodeDirectoryEntry, nodePresenceOf } from '../../store-node-directory.ts'
import type { NodePresenceInput } from '../../workspace-badges.ts'
import {
  compareLex,
  type MentionMatch,
  matchFilePath,
  matchMentionText,
  rankMentionCandidates,
} from './mention-search.ts'

export const MAX_NODE_RESULTS = 8
export const MAX_FOLDER_RESULTS = 8
export const MAX_FILE_RESULTS = 12
export const MAX_IMAGE_RESULTS = 6

export type MentionItem =
  | {
      kind: 'node'
      target: NodeReference
      name: string
      presence: NodePresenceInput
      isCurrent: boolean
      indices: readonly number[]
    }
  | {
      kind: 'folder'
      target: FolderReference
      path: string
      indices: readonly number[]
    }
  | {
      kind: 'file'
      target: FileReference
      path: string
      indices: readonly number[]
    }
  | {
      kind: 'image'
      target: ImageReference
      label: string
      name: string
      filePath: string
      indices: readonly number[]
    }

export interface MentionSection {
  kind: ReferenceKind
  title: string
  items: MentionItem[]
}

export interface MentionAttachment {
  filePath: string
  name: string
}

export interface MentionSources {
  nodes: readonly NodeDirectoryEntry[]
  currentNodeId: string
  dirs: readonly string[]
  files: readonly string[]
  attachments: readonly MentionAttachment[]
}

const EMPTY_MATCH: MentionMatch = { score: 0, indices: [] }

const nodeItems = (query: string, sources: MentionSources): MentionItem[] => {
  const hasQuery = query.length > 0
  const ranked = hasQuery
    ? rankMentionCandidates(
        query,
        sources.nodes.map((node) => ({
          item: node,
          kind: 'node' as const,
          text: node.name,
          bonus: node.id === sources.currentNodeId ? 5 : 0,
        })),
        MAX_NODE_RESULTS
      )
    : sources.nodes.slice(0, MAX_NODE_RESULTS).map((node) => ({
        item: node,
        kind: 'node' as const,
        text: node.name,
        match: EMPTY_MATCH,
      }))
  return ranked.map(({ item, match }) => ({
    kind: 'node',
    target: { kind: 'node', nodeId: item.id, fallbackName: item.name },
    name: item.name,
    presence: nodePresenceOf(item),
    isCurrent: item.id === sources.currentNodeId,
    indices: match.indices,
  }))
}

const pathItems = (
  kind: 'file' | 'folder',
  query: string,
  paths: readonly string[],
  limit: number
): MentionItem[] => {
  if (!query) return []
  const scored: { path: string; match: MentionMatch }[] = []
  for (const path of paths) {
    const match = matchFilePath(query, path)
    if (match) scored.push({ path, match })
  }
  scored.sort((a, b) => {
    if (b.match.score !== a.match.score) return b.match.score - a.match.score
    if (a.path.length !== b.path.length) return a.path.length - b.path.length
    return compareLex(a.path, b.path)
  })
  return scored.slice(0, limit).map(({ path, match }) => {
    if (kind === 'folder') {
      return { kind: 'folder', target: { kind: 'folder', path }, path, indices: match.indices }
    }
    return { kind: 'file', target: { kind: 'file', path }, path, indices: match.indices }
  })
}

const imageItems = (query: string, attachments: readonly MentionAttachment[]): MentionItem[] => {
  const items: { item: MentionItem; score: number }[] = []
  attachments.forEach((attachment, position) => {
    const index = position + 1
    const label = imageRefLabel(index)
    const labelMatch = query ? matchMentionText(query, label) : EMPTY_MATCH
    const nameMatch = query ? matchMentionText(query, attachment.name) : null
    if (query && !labelMatch && !nameMatch) return
    const byLabel = !nameMatch || (labelMatch && labelMatch.score >= nameMatch.score)
    items.push({
      score: (byLabel ? labelMatch?.score : nameMatch?.score) ?? 0,
      item: {
        kind: 'image',
        target: { kind: 'image', attachmentId: attachment.filePath, index },
        label,
        name: attachment.name,
        filePath: attachment.filePath,
        indices: byLabel ? (labelMatch?.indices ?? []) : [],
      },
    })
  })
  items.sort((a, b) => b.score - a.score)
  return items.slice(0, MAX_IMAGE_RESULTS).map((entry) => entry.item)
}

/**
 * Builds the unified `@` picker sections. With an empty query, folders and files are omitted (a
 * 20k-file repo has no useful "first 12"); nodes and attached images are listed immediately.
 */
export const buildMentionSections = (query: string, sources: MentionSources): MentionSection[] => {
  const trimmed = query.trim()
  const sections: MentionSection[] = [
    { kind: 'node', title: '节点', items: nodeItems(trimmed, sources) },
    {
      kind: 'folder',
      title: '文件夹',
      items: pathItems('folder', trimmed, sources.dirs, MAX_FOLDER_RESULTS),
    },
    {
      kind: 'file',
      title: '文件',
      items: pathItems('file', trimmed, sources.files, MAX_FILE_RESULTS),
    },
    { kind: 'image', title: '图片', items: imageItems(trimmed, sources.attachments) },
  ]
  return sections.filter((section) => section.items.length > 0)
}

export const flattenMentionSections = (sections: readonly MentionSection[]): MentionItem[] =>
  sections.flatMap((section) => section.items)

export const mentionTargetOf = (item: MentionItem): ReferenceTarget => item.target
