import { useState } from 'react'
import {
  classifyLlmEndpoint,
  type LlmConfigView,
  type LlmEndpointKind,
  sameLlmEndpoint,
} from '../../../../shared/llm.ts'
import {
  type CommitInputBindings,
  createDraftEditHandlers,
  type LlmStateCallbacks,
  type LlmTestFeedback,
  useAutosaveSavedCue,
  useKeyDraftOrigin,
  useLlmDraftSync,
  useLlmFieldCommits,
  useLlmSaveRunner,
  useLlmTestRunner,
} from './llm-section-hooks.ts'
import { buildLlmSavePatch, buildLlmTestInput } from './llm-section-utils.ts'

export type {
  CommitInputBindings,
  LlmStateCallbacks,
  LlmTestFeedback,
} from './llm-section-hooks.ts'
export { AUTOSAVE_SAVED_CUE_MS } from './llm-section-hooks.ts'

export interface LlmSectionViewModel {
  baseUrlDraft: string
  modelDraft: string
  apiKeyDraft: string
  endpointKind: LlmEndpointKind
  endpointChanged: boolean
  isClearingEndpointWithSavedKey: boolean
  keyDraftEndpointMismatch: boolean
  isKeyShown: boolean
  isSaving: boolean
  isTesting: boolean
  isAutosaveSavedVisible: boolean
  saveError: string | null
  testFeedback: LlmTestFeedback | null
  baseUrlBindings: CommitInputBindings
  modelBindings: CommitInputBindings
  apiKeyBindings: CommitInputBindings
  handleBaseUrlChange: (value: string) => void
  handleModelChange: (value: string) => void
  handleApiKeyChange: (value: string) => void
  handleDiscardKeyDraft: () => void
  handleToggleKeyShown: () => void
  handleClearKey: () => Promise<void>
  handleClearEndpointAndKey: () => Promise<void>
  handleSaveClick: () => Promise<void>
  handleTestClick: () => Promise<void>
}

export const useLlmSectionState = (
  config: LlmConfigView,
  loaded: boolean,
  { onSave, onTest }: LlmStateCallbacks
): LlmSectionViewModel => {
  const drafts = useLlmDraftSync(config)
  const { baseUrlDraft, modelDraft, apiKeyDraft } = drafts
  const saver = useLlmSaveRunner(loaded, onSave)
  const endpointChanged =
    config.has_api_key &&
    baseUrlDraft.trim() !== config.base_url &&
    !sameLlmEndpoint(baseUrlDraft, config.base_url)
  const savedCue = useAutosaveSavedCue()
  const commits = useLlmFieldCommits(
    drafts,
    saver.runSave,
    endpointChanged || classifyLlmEndpoint(baseUrlDraft) === 'invalid',
    savedCue
  )
  const tester = useLlmTestRunner(loaded, onTest)
  const [isKeyShown, setKeyShown] = useState(false)
  const keyOrigin = useKeyDraftOrigin(baseUrlDraft, apiKeyDraft, () => drafts.setApiKeyDraft(''))

  const resetDraftsAfterEdit = () => {
    savedCue.clear()
    tester.invalidateTest()
    saver.setSaveError(null)
  }

  const handleSaveClick = async (): Promise<void> => {
    if (endpointChanged && !apiKeyDraft.trim()) return
    if (saver.isSaving || classifyLlmEndpoint(baseUrlDraft) === 'invalid') return
    savedCue.clear()
    const patch = buildLlmSavePatch({
      baseUrl: baseUrlDraft,
      model: modelDraft,
      apiKey: apiKeyDraft,
    })
    const ok = await saver.runSave(patch)
    if (!ok || !saver.mountedRef.current) return
    drafts.baseBaselineRef.current = baseUrlDraft.trim()
    drafts.modelBaselineRef.current = modelDraft.trim()
    drafts.setBaseUrlDraft(baseUrlDraft.trim())
    drafts.setModelDraft(modelDraft.trim())
    drafts.setApiKeyDraft('')
  }

  const handleClearKey = async (): Promise<void> => {
    tester.invalidateTest()
    const ok = await saver.runSave({ api_key: null })
    if (ok && saver.mountedRef.current) drafts.setApiKeyDraft('')
  }

  // One-step atomic patch (empty URL + api_key: null) — never re-points a stored key to a new host.
  const handleClearEndpointAndKey = async (): Promise<void> => {
    resetDraftsAfterEdit()
    const ok = await saver.runSave({ base_url: '', api_key: null })
    if (!ok || !saver.mountedRef.current) return
    drafts.baseBaselineRef.current = ''
    drafts.setBaseUrlDraft('')
    keyOrigin.clearDraft()
  }

  const handleTestClick = () =>
    tester.handleTestClick(
      buildLlmTestInput({ baseUrl: baseUrlDraft, model: modelDraft, apiKey: apiKeyDraft })
    )

  return {
    baseUrlDraft,
    modelDraft,
    apiKeyDraft,
    endpointChanged,
    isClearingEndpointWithSavedKey: endpointChanged && baseUrlDraft.trim() === '',
    keyDraftEndpointMismatch: keyOrigin.isMismatch,
    endpointKind: classifyLlmEndpoint(baseUrlDraft),
    isKeyShown,
    isSaving: saver.isSaving,
    isTesting: tester.isTesting,
    isAutosaveSavedVisible: savedCue.isVisible,
    saveError: saver.saveError,
    testFeedback: tester.testFeedback,
    ...commits,
    ...createDraftEditHandlers({
      drafts,
      noteKeyDraftChange: keyOrigin.noteChange,
      clearKeyDraft: keyOrigin.clearDraft,
      onDraftEdited: resetDraftsAfterEdit,
    }),
    handleToggleKeyShown: () => setKeyShown((prev) => !prev),
    handleClearKey,
    handleClearEndpointAndKey,
    handleSaveClick,
    handleTestClick,
  }
}
