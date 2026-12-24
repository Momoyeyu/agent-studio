export type MarkdownInline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: MarkdownInline[] }
  | { type: 'emphasis'; children: MarkdownInline[] }
  | { type: 'strikethrough'; children: MarkdownInline[] }
  | { type: 'link'; url: string; children: MarkdownInline[] }
  | { type: 'image_ref'; index: number; label: string }
  | { type: 'mention_ref'; kind: 'node' | 'path'; label: string }

export type MarkdownTableAlign = 'left' | 'center' | 'right' | null

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: MarkdownInline[] }
  | { type: 'paragraph'; children: MarkdownInline[] }
  | { type: 'code'; language: string; code: string }
  | { type: 'blockquote'; children: MarkdownBlock[] }
  | { type: 'list'; ordered: boolean; start: number; items: MarkdownBlock[][] }
  | {
      type: 'table'
      align: MarkdownTableAlign[]
      header: MarkdownInline[][]
      rows: MarkdownInline[][][]
    }
  | { type: 'hr' }

export const MARKDOWN_MAX_DEPTH = 8
