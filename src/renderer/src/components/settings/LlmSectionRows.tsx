import { Check, Cloud, Eye, EyeOff, Info, Laptop, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { Badge, Button, cn, IconButton, Input } from '@/ui'
import type { LlmConfigView, LlmEndpointKind } from '../../../../shared/llm.ts'
import type { CommitInputBindings, LlmTestFeedback } from './llm-section-hooks.ts'
import {
  LLM_BASE_URL_PLACEHOLDER,
  LLM_ENDPOINT_INVALID_MESSAGE,
  LLM_MODEL_PLACEHOLDER,
  LLM_REASONING_MODEL_HINT,
  resolveApiKeyPlaceholder,
} from './llm-section-utils.ts'
import { SettingRow } from './SettingRow.tsx'

const INPUT_CLASS = 'font-mono text-[13px]'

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

const WarningNote = ({
  role,
  testId,
  actionTestId,
  actionLabel,
  disabled,
  onAction,
  children,
}: {
  role: 'alert' | 'status'
  testId: string
  actionTestId: string
  actionLabel: string
  disabled: boolean
  onAction: () => void
  children: ReactNode
}) => (
  <div
    role={role}
    data-testid={testId}
    className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-snug text-warning"
  >
    <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
    <span>{children}</span>
    <Button
      variant="ghost"
      size="sm"
      data-testid={actionTestId}
      disabled={disabled}
      onClick={onAction}
      className="-ml-1.5 h-6 px-2 text-[12px] text-warning"
    >
      {actionLabel}
    </Button>
  </div>
)

export const BaseUrlRow = ({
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
        className={INPUT_CLASS}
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
        <WarningNote
          role="status"
          testId="setting-llm-clear-endpoint-hint"
          actionTestId="setting-llm-clear-endpoint"
          actionLabel="清空地址并清除密钥"
          disabled={!loaded || isSaving}
          onAction={onRequestClearEndpointAndKey}
        >
          原密钥仅绑定原地址；清空地址需同时清除已保存的密钥。
        </WarningNote>
      )}
    </div>
  </SettingRow>
)

export const ModelRow = ({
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
        className={INPUT_CLASS}
      />
    </div>
  </SettingRow>
)

export const ApiKeyRow = ({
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
          className={cn('min-w-0 flex-1', INPUT_CLASS)}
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
        <WarningNote
          role="alert"
          testId="setting-llm-key-draft-notice"
          actionTestId="setting-llm-discard-key-draft"
          actionLabel="清空草稿"
          disabled={!loaded || isSaving}
          onAction={onDiscardDraft}
        >
          服务地址已变更：已输入的密钥草稿将用于新地址。请确认它属于该服务，或清空后重新输入。
        </WarningNote>
      )}
    </div>
  </SettingRow>
)

export const ActionRow = ({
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
