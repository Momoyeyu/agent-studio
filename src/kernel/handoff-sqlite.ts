import { readSqliteChatPage } from './chat-sqlite.ts'

/** Public messages for the target session only. The handoff never pages through a whole database. */
export const readHandoffSqlite = (file: string, brand: string, sessionId: string) => {
  const page = readSqliteChatPage(file, brand, sessionId)
  return { items: page.items, sampled: Boolean(page.before) }
}
