// Portions derived from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Bounded keyed disclosure store kept outside row components (native-chat-disclosure-store.ts).

import { useCallback, useSyncExternalStore } from 'react'

/** Bound fold memory per node across long-lived sessions. */
export const MAX_CHAT_DISCLOSURES = 512
/** Bound the number of per-node scopes kept across long runs and task switches (LRU). */
export const MAX_CHAT_DISCLOSURE_SCOPES = 256

const DEFAULT_SCOPE = '_default'
const EMPTY_MAP: ReadonlyMap<string, boolean> = new Map()

const scopes = new Map<string, ReadonlyMap<string, boolean>>()
const listeners = new Set<() => void>()

const touchScope = (scope: string): ReadonlyMap<string, boolean> | undefined => {
  const existing = scopes.get(scope)
  if (!existing) return undefined
  scopes.delete(scope)
  scopes.set(scope, existing)
  return existing
}

const evictOldestScopes = (protectedScope: string): void => {
  while (scopes.size > MAX_CHAT_DISCLOSURE_SCOPES) {
    let victim: string | undefined
    for (const candidate of scopes.keys()) {
      if (candidate === protectedScope || candidate === DEFAULT_SCOPE) continue
      victim = candidate
      break
    }
    if (victim === undefined) break
    scopes.delete(victim)
  }
}

/** Opening with `group` (a key prefix) closes that group's other open keys: one open at a time. */
export const nextDisclosureMap = (
  current: ReadonlyMap<string, boolean>,
  key: string,
  open: boolean,
  group?: string
): ReadonlyMap<string, boolean> => {
  const siblings =
    open && group !== undefined
      ? [...current].filter(([other, isOpen]) => isOpen && other !== key && other.startsWith(group))
      : []
  if (current.get(key) === open && siblings.length === 0) return current
  const updated = new Map(current)
  for (const [other] of siblings) updated.set(other, false)
  updated.delete(key)
  updated.set(key, open)
  while (updated.size > MAX_CHAT_DISCLOSURES) {
    const oldest = updated.keys().next().value
    if (oldest === undefined || oldest === key) break
    updated.delete(oldest)
  }
  return updated
}

const scopeKey = (nodeId: string | null | undefined): string => nodeId || DEFAULT_SCOPE

export const getChatDisclosures = (
  nodeId: string | null | undefined
): ReadonlyMap<string, boolean> => touchScope(scopeKey(nodeId)) ?? EMPTY_MAP

export const readChatDisclosure = (
  nodeId: string | null | undefined,
  key: string
): boolean | undefined => getChatDisclosures(nodeId).get(key)

const emit = () => {
  for (const listener of listeners) listener()
}

export const writeChatDisclosure = (
  nodeId: string | null | undefined,
  key: string,
  open: boolean,
  group?: string
): void => {
  const scope = scopeKey(nodeId)
  const current = getChatDisclosures(scope)
  const updated = nextDisclosureMap(current, key, open, group)
  if (updated === current) return
  scopes.delete(scope)
  scopes.set(scope, updated)
  evictOldestScopes(scope)
  emit()
}

export const clearChatDisclosures = (nodeId?: string | null): void => {
  if (nodeId === undefined) {
    if (scopes.size === 0) return
    scopes.clear()
    emit()
    return
  }
  if (!scopes.delete(scopeKey(nodeId))) return
  emit()
}

export const subscribeChatDisclosures = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export interface ChatDisclosure {
  open: boolean
  toggle: () => void
  setOpen: (next: boolean) => void
}

/** Remembered per `nodeId` + `key`; falls back to `initialOpen` until the reader toggles it. */
export const useChatDisclosure = (
  nodeId: string | null | undefined,
  key: string,
  initialOpen = false,
  group?: string
): ChatDisclosure => {
  const getSnapshot = () => getChatDisclosures(nodeId)
  const map = useSyncExternalStore(subscribeChatDisclosures, getSnapshot, getSnapshot)
  const open = map.get(key) ?? initialOpen
  const setOpen = useCallback(
    (next: boolean) => writeChatDisclosure(nodeId, key, next, group),
    [group, key, nodeId]
  )
  const toggle = useCallback(() => setOpen(!open), [open, setOpen])
  return { open, toggle, setOpen }
}
