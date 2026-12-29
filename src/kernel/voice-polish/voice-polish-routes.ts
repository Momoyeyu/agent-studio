import type { VoicePolishInput } from '../../shared/voice-polish.ts'
import { StudioRpcError } from '../rpc-error.ts'
import { master, optionalBoolean, type RpcBody, type RpcHandler } from '../rpc-helpers.ts'
import { getVoiceSettingsView, updateVoiceSettings } from './voice-settings-store.ts'

const requireRequestId = (body: RpcBody): string => {
  const requestId = typeof body.request_id === 'string' ? body.request_id.trim() : ''
  if (!requestId) throw new StudioRpcError('request_id is required', { code: 'invalid_request' })
  return requestId
}

const parseVoicePolishInput = (body: RpcBody): VoicePolishInput => {
  const requestId = requireRequestId(body)
  if (typeof body.text !== 'string') {
    throw new StudioRpcError('text must be a string', { code: 'invalid_request' })
  }
  return { request_id: requestId, text: body.text }
}

export const voicePolishRoutes: Record<string, RpcHandler> = {
  'voice.getSettings': master((_body, { service }) => getVoiceSettingsView(service.db)),
  'voice.updateSettings': master((body, { service }) =>
    updateVoiceSettings(service.db, { polish_enabled: optionalBoolean(body.polish_enabled) })
  ),
  'voice.polish': master((body, { service }) =>
    service.voicePolish.run(parseVoicePolishInput(body))
  ),
  'voice.cancelPolish': master((body, { service }) =>
    service.voicePolish.cancel(requireRequestId(body))
  ),
}
