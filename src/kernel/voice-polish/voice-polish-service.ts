import type {
  VoicePolishFallbackReason,
  VoicePolishInput,
  VoicePolishResult,
} from '../../shared/voice-polish.ts'
import { VOICE_POLISH_LIMITS, voicePolishMaxTokens } from '../../shared/voice-polish.ts'
import type { StudioDb } from '../db.ts'
import { type ChatClientDeps, streamChatCompletion } from '../llm/chat-client.ts'
import { getLlmProviderConfig } from '../llm/provider-store.ts'
import { evaluatePolishOutput } from './voice-polish-guard.ts'
import { buildVoicePolishMessages } from './voice-polish-prompt.ts'
import { getVoiceSettingsView } from './voice-settings-store.ts'

export interface VoicePolishServiceDeps {
  db: StudioDb
  chat?: typeof streamChatCompletion
  chatDeps?: ChatClientDeps
  now?: () => number
}

interface ActivePolish {
  requestId: string
  controller: AbortController
}

const TOKEN_LIMIT_FINISH_REASONS = new Set(['length', 'max_tokens'])
const MAX_LOGGED_REQUEST_ID_CHARS = 64

const isTokenLimitFinishReason = (reason: string | undefined): boolean =>
  reason !== undefined && TOKEN_LIMIT_FINISH_REASONS.has(reason.trim().toLowerCase())

export class VoicePolishService {
  private active: ActivePolish | null = null

  constructor(private readonly deps: VoicePolishServiceDeps) {}

  async run(input: VoicePolishInput): Promise<VoicePolishResult> {
    const now = this.deps.now ?? Date.now
    const startedAt = now()
    const raw = input.text
    const fallback = (reason: VoicePolishFallbackReason, status?: number): VoicePolishResult => {
      const elapsedMs = Math.max(0, now() - startedAt)
      console.warn('[voice-polish] fallback', {
        request_id: input.request_id.slice(0, MAX_LOGGED_REQUEST_ID_CHARS),
        reason,
        ...(status === undefined ? {} : { status }),
        input_chars: raw.length,
        elapsed_ms: elapsedMs,
      })
      return {
        request_id: input.request_id,
        text: raw,
        polished: false,
        reason,
        elapsed_ms: elapsedMs,
      }
    }

    if (!getVoiceSettingsView(this.deps.db).polish_active) return fallback('inactive')
    if (!raw.trim()) return fallback('empty_input')
    if (raw.length > VOICE_POLISH_LIMITS.MAX_INPUT_CHARS) return fallback('too_long')

    this.active?.controller.abort()
    const controller = new AbortController()
    this.active = { requestId: input.request_id, controller }

    try {
      const config = getLlmProviderConfig(this.deps.db)
      const chat = this.deps.chat ?? streamChatCompletion
      const outcome = await chat(
        config,
        {
          model: config.model,
          messages: buildVoicePolishMessages(raw),
          maxTokens: voicePolishMaxTokens(raw.length),
          temperature: 0,
          stream: true,
          firstChunkTimeoutMs: VOICE_POLISH_LIMITS.FIRST_CHUNK_TIMEOUT_MS,
          hardTimeoutMs: VOICE_POLISH_LIMITS.HARD_TIMEOUT_MS,
          idleTimeoutMs: VOICE_POLISH_LIMITS.SSE_IDLE_TIMEOUT_MS,
        },
        { signal: controller.signal, deps: this.deps.chatDeps }
      )
      if (!outcome.ok) return fallback(outcome.error_code, outcome.status)
      if (isTokenLimitFinishReason(outcome.finish_reason)) return fallback('truncated')
      const accepted = evaluatePolishOutput(outcome.text, raw)
      if (accepted === null) return fallback('guard_rejected')
      return {
        request_id: input.request_id,
        text: accepted,
        polished: true,
        reason: null,
        elapsed_ms: Math.max(0, now() - startedAt),
      }
    } catch {
      return fallback('network_error')
    } finally {
      if (this.active?.requestId === input.request_id) this.active = null
    }
  }

  cancel(requestId: string): { cancelled: boolean } {
    if (!this.active || this.active.requestId !== requestId) return { cancelled: false }
    this.active.controller.abort()
    this.active = null
    return { cancelled: true }
  }

  dispose(): void {
    this.active?.controller.abort()
    this.active = null
  }
}
