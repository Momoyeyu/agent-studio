import type { KeyboardEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { formatErrorMessage, useImeCompositionGuard } from '@/ui'
import {
  classifyLlmEndpoint,
  type LlmConfigPatch,
  type LlmConfigView,
  type LlmTestInput,
  type LlmTestResult,
  sameLlmEndpoint,
} from '../../../../shared/llm.ts'

export interface LlmStateCallbacks {
  onSave: (patch: LlmConfigPatch) => Promise<void>
  onTest: (draft: LlmTestInput) => Promise<LlmTestResult>
}

export interface CommitInputBindings {
  onBlur: () => void
  onCompositionStart: () => void
  onCompositionEnd: () => void
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
}

export interface LlmTestFeedback {
  ok: boolean
  text: string
}

type ImeGuard = ReturnType<typeof useImeCompositionGuard>

const formatTestResult = (result: LlmTestResult): LlmTestFeedback => {
  if (result.ok) return { ok: true, text: `连接成功 · ${result.latency_ms} ms` }
  return { ok: false, text: result.message?.trim() || '连接失败' }
}

const runTestDraft = async (
  draft: LlmTestInput,
  onTest: (draft: LlmTestInput) => Promise<LlmTestResult>
): Promise<LlmTestFeedback> => {
  try {
    return formatTestResult(await onTest(draft))
  } catch (err) {
    return { ok: false, text: formatErrorMessage(err) }
  }
}

const createCommitBindings = (ime: ImeGuard, commit: () => Promise<void>): CommitInputBindings => ({
  onBlur: () => {
    void commit()
  },
  onCompositionStart: ime.onCompositionStart,
  onCompositionEnd: ime.onCompositionEnd,
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || ime.isImeKey(event.nativeEvent)) return
    event.preventDefault()
    void commit()
  },
})

export const useLlmDraftSync = (config: LlmConfigView) => {
  const [baseUrlDraft, setBaseUrlDraft] = useState(config.base_url)
  const [modelDraft, setModelDraft] = useState(config.model)
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const baseBaselineRef = useRef(config.base_url)
  const modelBaselineRef = useRef(config.model)
  const keyMetaRef = useRef({ hasKey: config.has_api_key, hint: config.api_key_hint })

  useEffect(() => {
    setBaseUrlDraft(config.base_url)
    baseBaselineRef.current = config.base_url
  }, [config.base_url])
  useEffect(() => {
    setModelDraft(config.model)
    modelBaselineRef.current = config.model
  }, [config.model])
  useEffect(() => {
    const prev = keyMetaRef.current
    if (prev.hasKey === config.has_api_key && prev.hint === config.api_key_hint) return
    keyMetaRef.current = { hasKey: config.has_api_key, hint: config.api_key_hint }
    setApiKeyDraft('')
  }, [config.has_api_key, config.api_key_hint])

  return {
    baseUrlDraft,
    modelDraft,
    apiKeyDraft,
    setBaseUrlDraft,
    setModelDraft,
    setApiKeyDraft,
    baseBaselineRef,
    modelBaselineRef,
  }
}

export type DraftSync = ReturnType<typeof useLlmDraftSync>
export type RunSave = (patch: LlmConfigPatch) => Promise<boolean>

export const useLlmSaveRunner = (loaded: boolean, onSave: LlmStateCallbacks['onSave']) => {
  const [isSaving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const inFlightRef = useRef(0)
  const mountedRef = useRef(true)
  const loadedRef = useRef(loaded)
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  loadedRef.current = loaded

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const runSave: RunSave = async (patch) => {
    if (!loadedRef.current) return false
    inFlightRef.current += 1
    setSaving(true)
    setSaveError(null)
    try {
      await onSaveRef.current(patch)
      return true
    } catch (err) {
      if (mountedRef.current) setSaveError(formatErrorMessage(err))
      return false
    } finally {
      inFlightRef.current -= 1
      if (mountedRef.current && inFlightRef.current === 0) setSaving(false)
    }
  }

  return { isSaving, saveError, setSaveError, runSave, mountedRef }
}

export const AUTOSAVE_SAVED_CUE_MS = 2000

export const useAutosaveSavedCue = () => {
  const [isVisible, setVisible] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clear = () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = null
    setVisible(false)
  }
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    },
    []
  )
  const show = () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    setVisible(true)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setVisible(false)
    }, AUTOSAVE_SAVED_CUE_MS)
  }
  return { isVisible, show, clear }
}

type AutosaveSavedCue = ReturnType<typeof useAutosaveSavedCue>

export const useLlmFieldCommits = (
  drafts: DraftSync,
  runSave: RunSave,
  defer: boolean,
  savedCue: AutosaveSavedCue
) => {
  const ime = useImeCompositionGuard()

  const commitBaseUrl = async (): Promise<void> => {
    if (defer) return
    const next = drafts.baseUrlDraft.trim()
    if (classifyLlmEndpoint(next) === 'invalid') return
    const prev = drafts.baseBaselineRef.current
    if (next === prev) return
    drafts.baseBaselineRef.current = next
    const ok = await runSave({ base_url: next })
    if (!ok && drafts.baseBaselineRef.current === next) drafts.baseBaselineRef.current = prev
    if (ok) savedCue.show()
  }

  const commitModel = async (): Promise<void> => {
    if (defer) return
    const next = drafts.modelDraft.trim()
    const prev = drafts.modelBaselineRef.current
    if (next === prev) return
    drafts.modelBaselineRef.current = next
    const ok = await runSave({ model: next })
    if (!ok && drafts.modelBaselineRef.current === next) drafts.modelBaselineRef.current = prev
    if (ok) savedCue.show()
  }

  const commitApiKey = async (): Promise<void> => {
    if (defer) return
    const next = drafts.apiKeyDraft.trim()
    if (!next) return
    const ok = await runSave({ api_key: next })
    if (!ok) return
    drafts.setApiKeyDraft('')
    savedCue.show()
  }

  return {
    baseUrlBindings: createCommitBindings(ime, commitBaseUrl),
    modelBindings: createCommitBindings(ime, commitModel),
    apiKeyBindings: createCommitBindings(ime, commitApiKey),
  }
}

export const useLlmTestRunner = (loaded: boolean, onTest: LlmStateCallbacks['onTest']) => {
  const [isTesting, setTesting] = useState(false)
  const [testFeedback, setTestFeedback] = useState<LlmTestFeedback | null>(null)
  const testingRef = useRef(false)
  const revision = useRef(0)
  const invalidateTest = () => {
    revision.current += 1
    setTestFeedback(null)
  }
  const onTestRef = useRef(onTest)
  onTestRef.current = onTest

  const handleTestClick = async (input: LlmTestInput): Promise<void> => {
    if (!loaded || testingRef.current) return
    testingRef.current = true
    setTesting(true)
    setTestFeedback(null)
    const startedAt = revision.current
    const next = await runTestDraft(input, onTestRef.current)
    testingRef.current = false
    if (revision.current === startedAt) setTestFeedback(next)
    setTesting(false)
  }

  return { isTesting, testFeedback, invalidateTest, handleTestClick }
}

// Typed drafts are never silently dropped; we warn when the draft was entered for another endpoint.
export const useKeyDraftOrigin = (
  baseUrlDraft: string,
  apiKeyDraft: string,
  clearDraft: () => void
) => {
  const originRef = useRef(baseUrlDraft)
  const originKind = classifyLlmEndpoint(originRef.current)
  const isMismatch =
    apiKeyDraft.trim() !== '' &&
    (originKind === 'cloud' || originKind === 'loopback') &&
    !sameLlmEndpoint(baseUrlDraft, originRef.current)
  return {
    isMismatch,
    noteChange: (nextDraft: string) => {
      if ((apiKeyDraft.trim() !== '') !== (nextDraft.trim() !== ''))
        originRef.current = baseUrlDraft
    },
    clearDraft: () => {
      originRef.current = baseUrlDraft
      clearDraft()
    },
  }
}

interface DraftEditDeps {
  drafts: DraftSync
  noteKeyDraftChange: (nextDraft: string) => void
  clearKeyDraft: () => void
  onDraftEdited: () => void
}

export const createDraftEditHandlers = ({
  drafts,
  noteKeyDraftChange,
  clearKeyDraft,
  onDraftEdited,
}: DraftEditDeps) => ({
  handleBaseUrlChange: (value: string) => {
    onDraftEdited()
    drafts.setBaseUrlDraft(value)
  },
  handleModelChange: (value: string) => {
    onDraftEdited()
    drafts.setModelDraft(value)
  },
  handleApiKeyChange: (value: string) => {
    onDraftEdited()
    noteKeyDraftChange(value)
    drafts.setApiKeyDraft(value)
  },
  handleDiscardKeyDraft: () => {
    onDraftEdited()
    clearKeyDraft()
  },
})
