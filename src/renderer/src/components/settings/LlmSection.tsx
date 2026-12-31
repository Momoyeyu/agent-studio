import { Check, Cloud, Eye, EyeOff, Info, Laptop, TriangleAlert } from 'lucide-react'
import type { JSX, ReactNode } from 'react'
import { useState } from 'react'
import { Badge, Button, ConfirmDialog, cn, IconButton, Input } from '@/ui'
import type {
  LlmConfigPatch,
  LlmConfigView,
  LlmEndpointKind,
  LlmTestInput,
  LlmTestResult,
} from '../../../../shared/llm.ts'
import {
  type CommitInputBindings,
  type LlmTestFeedback,
  useLlmSectionState,
} from './llm-section-state.ts'
import {
  LLM_BASE_URL_PLACEHOLDER,
  LLM_ENDPOINT_INVALID_MESSAGE,
  LLM_MODEL_PLACEHOLDER,
  LLM_REASONING_MODEL_HINT,
  resolveApiKeyPlaceholder,
} from './llm-section-utils.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'

export interface LlmSectionProps {
  config: LlmConfigView
  loaded: boolean
  onSave: (patch: LlmConfigPatch) => Promise<void>
  onTest: (draft: LlmTestInput) => Promise<LlmTestResult>
}

const EndpointBadge = ({ kind }: { kind: LlmEndpointKind }): ReactNode => {
  if (kind === 'loopback') {
    return (
      <Badge tone="accent" data-testid="setting-llm-endpoint-badge" data-kind={kind}>
        <Laptop size={12} strokeWidth={1.75} aria-hidden="true" />
        本机 · 数据不出本机
      </Badge>
    )
  }
  if (kind === 'cloud') {
    return (
      <Badge tone="neutral" data-testid="setting-llm-endpoint-badge" data-kind={kind}>
        <Cloud size={12} strokeWidth={1.75} aria-hidden="true" />
        云端 · 请求将发送到该服务
      </Badge>
    )
  }
  return null
}

const BaseUrlRow = ({
  draft,
  endpointKind,
  isClearingWithSavedKey,
  loaded,
  isSaving,
  bindings,
  onChange,
  onRequestClearEndpointAndKey,
}: {
  draft: string
  endpointKind: LlmEndpointKind
  isClearingWithSavedKey: boolean
  loaded: boolean
  isSaving: boolean
  bindings: CommitInputBindings
  onChange: (value: string) => void
  onRequestClearEndpointAndKey: () => void
}) => (
  <SettingRow
    controlId="setting-llm-base-url"
    title="Base URL"
    badge={<EndpointBadge kind={endpointKind} />}
  >
    <div className="mt-2.5 space-y-2">
      <Input
        id="setting-llm-base-url"
        data-testid="setting-llm-base-url"
        value={draft}
        placeholder={LLM_BASE_URL_PLACEHOLDER}
        autoComplete="off"
        spellCheck={false}
        disabled={!loaded}
        invalid={endpointKind === 'invalid'}
        onChange={(event) => onChange(event.target.value)}
        {...bindings}
        className="font-mono text-[13px]"
      />
      {endpointKind === 'invalid' && (
        <p
          role="alert"
          data-testid="setting-llm-endpoint-error"
          className="text-[12.5px] text-danger"
        >
          {LLM_ENDPOINT_INVALID_MESSAGE}
        </p>
      )}
      {isClearingWithSavedKey && (
        <div
          role="status"
          data-testid="setting-llm-clear-endpoint-hint"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-snug text-warning"
        >
          <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
          <span>原密钥仅绑定原地址；清空地址需同时清除已保存的密钥。</span>
          <Button
            variant="ghost"
            size="sm"
            data-testid="setting-llm-clear-endpoint"
            disabled={!loaded || isSaving}
            onClick={onRequestClearEndpointAndKey}
            className="-ml-1.5 h-6 px-2 text-[12px] text-warning"
          >
            清空地址并清除密钥
          </Button>
        </div>
      )}
    </div>
  </SettingRow>
)

const ModelRow = ({
  draft,
  loaded,
  bindings,
  onChange,
}: {
  draft: string
  loaded: boolean
  bindings: CommitInputBindings
  onChange: (value: string) => void
}) => (
  <SettingRow
    controlId="setting-llm-model"
    title="模型"
    badge={
      <IconButton
        size="xs"
        variant="ghost"
        aria-label="模型选择说明"
        tooltip={LLM_REASONING_MODEL_HINT}
        tooltipSide="bottom"
        data-testid="setting-llm-model-hint"
        disabled={!loaded}
        className="-my-0.5 h-5 w-5"
      >
        <Info aria-hidden="true" />
      </IconButton>
    }
  >
    <div className="mt-2.5">
      <Input
        id="setting-llm-model"
        data-testid="setting-llm-model"
        value={draft}
        placeholder={LLM_MODEL_PLACEHOLDER}
        autoComplete="off"
        spellCheck={false}
        disabled={!loaded}
        onChange={(event) => onChange(event.target.value)}
        {...bindings}
        className="font-mono text-[13px]"
      />
    </div>
  </SettingRow>
)

const ApiKeyRow = ({
  config,
  endpointChanged,
  keyDraftEndpointMismatch,
  draft,
  isShown,
  isSaving,
  loaded,
  bindings,
  onChange,
  onDiscardDraft,
  onToggleShown,
  onClear,
}: {
  config: LlmConfigView
  endpointChanged: boolean
  keyDraftEndpointMismatch: boolean
  draft: string
  isShown: boolean
  isSaving: boolean
  loaded: boolean
  bindings: CommitInputBindings
  onChange: (value: string) => void
  onDiscardDraft: () => void
  onToggleShown: () => void
  onClear: () => void
}) => (
  <SettingRow
    controlId="setting-llm-api-key"
    title="API 密钥"
    description={
      endpointChanged
        ? '原密钥仅用于原服务。请输入新密钥并保存，或先清除原密钥。'
        : '留空则保持当前已保存的密钥不变'
    }
    badge={
      config.has_api_key && !endpointChanged ? <Badge tone="neutral">已保存</Badge> : undefined
    }
  >
    <div className="mt-2.5 space-y-2">
      <div className="flex items-center gap-2">
        <Input
          id="setting-llm-api-key"
          data-testid="setting-llm-api-key"
          type={isShown ? 'text' : 'password'}
          value={draft}
          placeholder={endpointChanged ? '输入新服务的 API 密钥' : resolveApiKeyPlaceholder(config)}
          autoComplete="off"
          spellCheck={false}
          disabled={!loaded}
          onChange={(event) => onChange(event.target.value)}
          {...bindings}
          className="min-w-0 flex-1 font-mono text-[13px]"
        />
        <IconButton
          size="sm"
          variant="ghost"
          active={isShown}
          aria-label={isShown ? '隐藏 API 密钥' : '显示 API 密钥'}
          data-testid="setting-llm-toggle-key"
          disabled={!loaded}
          onClick={onToggleShown}
        >
          {isShown ? (
            <EyeOff size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Eye size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </IconButton>
        {config.has_api_key && (
          <Button
            variant="ghost"
            size="sm"
            data-testid="setting-llm-clear-key"
            disabled={!loaded || isSaving}
            onClick={onClear}
          >
            清除
          </Button>
        )}
      </div>
      {keyDraftEndpointMismatch && (
        <div
          role="alert"
          data-testid="setting-llm-key-draft-notice"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-snug text-warning"
        >
          <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
          <span>
            服务地址已变更：已输入的密钥草稿将用于新地址。请确认它属于该服务，或清空后重新输入。
          </span>
          <Button
            variant="ghost"
            size="sm"
            data-testid="setting-llm-discard-key-draft"
            disabled={!loaded || isSaving}
            onClick={onDiscardDraft}
            className="-ml-1.5 h-6 px-2 text-[12px] text-warning"
          >
            清空草稿
          </Button>
        </div>
      )}
    </div>
  </SettingRow>
)

const ActionRow = ({
  loaded,
  isSaveDisabled,
  isSaving,
  isTesting,
  isAutosaveSavedVisible,
  saveError,
  testFeedback,
  onTest,
  onSave,
}: {
  loaded: boolean
  isSaveDisabled: boolean
  isSaving: boolean
  isTesting: boolean
  isAutosaveSavedVisible: boolean
  saveError: string | null
  testFeedback: LlmTestFeedback | null
  onTest: () => void
  onSave: () => void
}) => {
  const hasFeedback = Boolean(testFeedback || saveError || isAutosaveSavedVisible)
  return (
    <SettingRow
      title="连接与保存"
      description="测试连接仅检查当前输入，不会保存配置"
      control={
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            data-testid="setting-llm-test"
            loading={isTesting}
            disabled={!loaded}
            onClick={onTest}
          >
            测试连接
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="setting-llm-save"
            loading={isSaving}
            disabled={!loaded || isSaveDisabled}
            onClick={onSave}
          >
            保存
          </Button>
        </div>
      }
    >
      {hasFeedback ? (
        <div className="mt-3 space-y-1.5">
          {isAutosaveSavedVisible && (
            <p
              role="status"
              aria-live="polite"
              data-testid="setting-llm-autosaved"
              className="inline-flex items-center gap-1.5 text-[12.5px] text-success"
            >
              <Check size={14} strokeWidth={2} aria-hidden="true" />
              已保存
            </p>
          )}
          {testFeedback && (
            <p
              role="status"
              data-testid="setting-llm-test-result"
              className={cn('text-[12.5px]', testFeedback.ok ? 'text-success' : 'text-danger')}
            >
              {testFeedback.text}
            </p>
          )}
          {saveError && (
            <p
              role="alert"
              data-testid="setting-llm-save-error"
              className="text-[12.5px] text-danger"
            >
              {saveError}
            </p>
          )}
        </div>
      ) : null}
    </SettingRow>
  )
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
