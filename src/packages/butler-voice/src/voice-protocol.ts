/** Butler real-time voice gateway protocol v1 definitions and wire helpers. */

export const DEFAULT_BUTLER_VOICE_GATEWAY_URL = 'https://voice.zhesi.cc:8000'
export const DEFAULT_BUTLER_VOICE_ID = 'zh_female_vv_jupiter_bigtts'
export const VOICE_PROTOCOL_VERSION = 1
export const VOICE_WS_SUBPROTOCOL = 'voice'
export const VOICE_DIALOGUE_MODEL_ID = 'doubao-dialogue-1.2.6.1'
export const VOICE_ASR_MODEL_ID = 'doubao-asr-realtime-2.0'
export const VOICE_INPUT_SAMPLE_RATE = 16_000
export const VOICE_OUTPUT_SAMPLE_RATE = 24_000
export const VOICE_FRAME_MS = 20
export const VOICE_INPUT_FRAME_BYTES = (VOICE_INPUT_SAMPLE_RATE * VOICE_FRAME_MS * 2) / 1000
export const MAX_CLIENT_FRAME_BYTES = 1024 * 1024
export const MAX_SECRETARY_TOOL_RESULT_CHARS = 6_000
export const MAX_CONTEXT_TEXT_CHARS = 10_000

const API_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/

export type VoiceSessionState = 'pending' | 'listening' | 'speaking' | 'tool_pending' | 'closed'

export type VoiceMessageItem = {
  role: 'user' | 'assistant'
  text: string
}

export type VoiceToolDefinition = {
  name: string
  description?: string
  parameters?: Record<string, unknown>
}

export type VoiceAudioFormat = {
  encoding: 's16le'
  rate: number
  channels: 1
}

export type VoiceClientEvent =
  | {
      type: 'session.update'
      event_id?: string
      model?: string
      instructions?: string
      tools?: VoiceToolDefinition[]
      context?: VoiceMessageItem[]
      greeting?: string
      toolTimeoutMs?: number
      audio?: {
        input?: VoiceAudioFormat
        output?: VoiceAudioFormat
      }
      options?: Record<string, unknown>
    }
  | { type: 'input_audio_buffer.commit'; event_id?: string }
  | { type: 'input_audio_buffer.mute'; event_id?: string; mute: boolean }
  | { type: 'response.cancel'; event_id?: string }
  | { type: 'speech.create'; event_id?: string; text: string }
  | { type: 'context.inject'; event_id?: string; text: string; role?: 'user' }
  | { type: 'tool.result'; event_id?: string; call_id: string; output: string }
  | { type: 'session.close'; event_id?: string }

export type VoiceServerErrorPayload = {
  code: string
  message: string
  param?: string
  fatal: boolean
  vendor?: { code: string; message: string }
}

export type VoiceServerEvent =
  | {
      type: 'session.created'
      protocol: number
      session: { id: string; state: VoiceSessionState }
    }
  | {
      type: 'session.updated'
      event_id?: string
      session: { id: string; model: string; state: VoiceSessionState; config: unknown }
    }
  | {
      type: 'session.resumed'
      session: { id: string; model: string; state: VoiceSessionState; config: unknown }
    }
  | { type: 'session.closed'; event_id?: string; reason: string }
  | { type: 'input_audio_transcription.started'; utterance_id: string }
  | {
      type: 'input_audio_transcription.delta'
      utterance_id: string
      text: string
      revision: number
    }
  | { type: 'input_audio_transcription.completed'; utterance_id: string; text: string }
  | {
      type: 'input_audio_transcription.failed'
      utterance_id?: string
      error: { code: string; message: string }
    }
  | { type: 'input_audio_buffer.committed'; event_id?: string }
  | {
      type: 'transcription.segment'
      segment_id: string
      utterance_id: string
      text: string
      index: number
    }
  | { type: 'response.created'; response_id: string }
  | { type: 'response.output_text.delta'; response_id: string; delta: string }
  | { type: 'response.output_text.done'; response_id: string; text: string }
  | { type: 'response.output_audio.started'; response_id: string }
  | { type: 'response.output_audio.done'; response_id: string; samples: number }
  | { type: 'response.done'; response_id: string; usage?: Record<string, number> }
  | {
      type: 'response.canceled'
      event_id?: string
      response_id?: string
      reason: 'client' | 'barge_in' | 'server'
    }
  | {
      type: 'tool.call'
      call_id: string
      name: string
      arguments: string
      batch_id: string
    }
  | {
      type: 'conversation.item.added'
      event_id?: string
      items: { id?: string; role: string; text: string }[]
      source: 'client' | 'inject'
    }
  | { type: 'context.injected'; event_id?: string; status: 'applied' | 'queued' }
  | { type: 'error'; event_id?: string; logid?: string; error: VoiceServerErrorPayload }

/** Returns true for loopback, RFC1918 private LAN, and RFC6598/WireGuard/Tailscale addresses. */
export function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  if (!host) {
    return false
  }
  if (host === 'localhost' || host === '::1' || host.endsWith('.local')) {
    return true
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!ipv4Match) {
    return false
  }
  const a = Number(ipv4Match[1])
  const b = Number(ipv4Match[2])
  const c = Number(ipv4Match[3])
  const d = Number(ipv4Match[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) {
    return false
  }
  if (a === 127 || a === 10) {
    return true
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true
  }
  if (a === 192 && b === 168) {
    return true
  }
  // RFC 6598 / WireGuard / Tailscale CGNAT space (100.64.0.0/10)
  if (a === 100 && b >= 64 && b <= 127) {
    return true
  }
  return false
}

export function normalizeVoiceGatewayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new Error('Voice gateway URL is required')
  }
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Voice gateway URL must use http:// or https://')
  }
  if (parsed.protocol === 'http:' && !isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(
      'Public voice gateway URL must use https:// (http:// is allowed only on loopback or private/WireGuard networks)'
    )
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Voice gateway URL must not include query parameters or hash')
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${normalizedPath}`
}

export function validateVoiceApiKey(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (!API_KEY_PATTERN.test(trimmed)) {
    throw new Error('Voice business API key must contain 8-128 letters, digits, "_" or "-"')
  }
  return trimmed
}

export function maskVoiceApiKey(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (trimmed.length <= 8) {
    return trimmed ? '****' : ''
  }
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`
}

export function toVoiceWsUrl(gatewayUrl: string): string {
  const normalized = normalizeVoiceGatewayUrl(gatewayUrl)
  const parsed = new URL(normalized)
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/v1/voice/ws`
  return parsed.toString()
}

export function buildVoiceSubprotocols(apiKey: string, resumeSessionId?: string): string[] {
  const validKey = validateVoiceApiKey(apiKey)
  return resumeSessionId
    ? [VOICE_WS_SUBPROTOCOL, `bearer.${validKey}`, `resume.${resumeSessionId}`]
    : [VOICE_WS_SUBPROTOCOL, `bearer.${validKey}`]
}

export function clampTextByCodePoints(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text
  }
  let count = 0
  let index = 0
  while (index < text.length && count < maxChars) {
    const code = text.codePointAt(index)
    index += code !== undefined && code > 0xffff ? 2 : 1
    count += 1
  }
  return text.slice(0, index)
}

export type VoiceInjectResponse = {
  status: 'applied' | 'queued'
}

/** Inject background findings into an active voice session via HTTP POST /v1/voice/sessions/:id/inject. */
export async function injectVoiceSessionContext(params: {
  gatewayUrl: string
  apiKey: string
  sessionId: string
  text: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<VoiceInjectResponse> {
  const baseUrl = normalizeVoiceGatewayUrl(params.gatewayUrl)
  const validKey = validateVoiceApiKey(params.apiKey)
  const boundedText = clampTextByCodePoints(params.text.trim(), MAX_CONTEXT_TEXT_CHARS)
  if (!boundedText) {
    throw new Error('Inject text cannot be empty')
  }
  const url = `${baseUrl}/v1/voice/sessions/${encodeURIComponent(params.sessionId)}/inject`
  const fetchFn = params.fetchImpl ?? globalThis.fetch
  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${validKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ text: boundedText, role: 'user' }),
    signal: params.signal
  })
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '')
    throw new Error(
      `Voice inject failed (${response.status}): ${bodyText.slice(0, 240) || response.statusText}`
    )
  }
  const parsed: unknown = await response.json()
  const status =
    typeof parsed === 'object' && parsed !== null && 'status' in parsed ? parsed.status : undefined
  return { status: status === 'queued' ? 'queued' : 'applied' }
}
