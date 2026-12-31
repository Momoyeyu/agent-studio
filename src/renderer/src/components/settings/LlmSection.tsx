import type { JSX } from 'react'
import { useState } from 'react'
import { ConfirmDialog } from '@/ui'
import type {
  LlmConfigPatch,
  LlmConfigView,
  LlmTestInput,
  LlmTestResult,
} from '../../../../shared/llm.ts'
import { ActionRow, ApiKeyRow, BaseUrlRow, ModelRow } from './LlmSectionRows.tsx'
import { useLlmSectionState } from './llm-section-state.ts'
import { SettingGroup } from './SettingGroup.tsx'

export interface LlmSectionProps {
  config: LlmConfigView
  loaded: boolean
  onSave: (patch: LlmConfigPatch) => Promise<void>
  onTest: (draft: LlmTestInput) => Promise<LlmTestResult>
}

export const LlmSection: (props: LlmSectionProps) => JSX.Element = ({
  config,
  loaded,
  onSave,
  onTest,
}) => {
  const view = useLlmSectionState(config, loaded, { onSave, onTest })
  const [isConfirmingClearKey, setConfirmingClearKey] = useState(false)
  const [isConfirmingClearEndpoint, setConfirmingClearEndpoint] = useState(false)
  return (
    <>
      <SettingGroup caption="服务配置">
        <BaseUrlRow
          draft={view.baseUrlDraft}
          endpointKind={view.endpointKind}
          isClearingWithSavedKey={view.isClearingEndpointWithSavedKey}
          loaded={loaded}
          isSaving={view.isSaving}
          bindings={view.baseUrlBindings}
          onChange={view.handleBaseUrlChange}
          onRequestClearEndpointAndKey={() => setConfirmingClearEndpoint(true)}
        />
        <ModelRow
          draft={view.modelDraft}
          loaded={loaded}
          bindings={view.modelBindings}
          onChange={view.handleModelChange}
        />
        <ApiKeyRow
          config={config}
          endpointChanged={view.endpointChanged}
          keyDraftEndpointMismatch={view.keyDraftEndpointMismatch}
          draft={view.apiKeyDraft}
          isShown={view.isKeyShown}
          isSaving={view.isSaving}
          loaded={loaded}
          bindings={view.apiKeyBindings}
          onChange={view.handleApiKeyChange}
          onDiscardDraft={view.handleDiscardKeyDraft}
          onToggleShown={view.handleToggleKeyShown}
          onClear={() => setConfirmingClearKey(true)}
        />
        <ActionRow
          loaded={loaded}
          isSaveDisabled={
            view.endpointKind === 'invalid' || (view.endpointChanged && !view.apiKeyDraft.trim())
          }
          isSaving={view.isSaving}
          isTesting={view.isTesting}
          isAutosaveSavedVisible={view.isAutosaveSavedVisible}
          saveError={view.saveError}
          testFeedback={view.testFeedback}
          onTest={() => void view.handleTestClick()}
          onSave={() => void view.handleSaveClick()}
        />
      </SettingGroup>
      {isConfirmingClearKey && (
        <ConfirmDialog
          data-testid="setting-llm-clear-key-confirm"
          title="清除已保存的 API 密钥？"
          description="清除后，使用该密钥的请求将无法通过鉴权，需要重新输入密钥。若已输入新密钥，直接保存即可覆盖。"
          confirmLabel="清除"
          cancelLabel="取消"
          danger
          onClose={() => setConfirmingClearKey(false)}
          onConfirm={view.handleClearKey}
        />
      )}
      {isConfirmingClearEndpoint && (
        <ConfirmDialog
          data-testid="setting-llm-clear-endpoint-confirm"
          title="清空服务地址和已保存的密钥？"
          description="将一次性保存空的 Base URL 并清除已保存的 API 密钥，原密钥不会用于任何新地址；需要时可重新配置。"
          confirmLabel="清空并清除"
          cancelLabel="取消"
          danger
          onClose={() => setConfirmingClearEndpoint(false)}
          onConfirm={view.handleClearEndpointAndKey}
        />
      )}
    </>
  )
}
