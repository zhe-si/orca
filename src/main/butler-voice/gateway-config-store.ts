import { z } from 'zod'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import { createEncryptedApiKeyFileStore } from '../credentials/encrypted-api-key-file-store'
import { savedCredentialUnreadable } from '../credentials/saved-credential-readability'
import {
  DEFAULT_BUTLER_VOICE_GATEWAY_URL,
  DEFAULT_BUTLER_VOICE_ID,
  maskVoiceApiKey,
  normalizeVoiceGatewayUrl,
  validateVoiceApiKey,
  type ButlerVoiceClientSessionAuth,
  type ButlerVoiceGatewayConfigStatus
} from '../../packages/butler-voice/src'

export type StoredButlerVoiceConfig = {
  gatewayUrl: string
  apiKey: string
  voice: string
  defaultAsrEnabled: boolean
}

const store = createEncryptedApiKeyFileStore({
  fileName: 'butler-voice-gateway.enc',
  envelopePrefix: 'orca-butler-voice:v1:',
  providerLabel: 'Butler Voice Gateway',
  logScope: 'butler-voice'
})

const storedConfigSchema = lazyZodSchema(() =>
  z.object({
    gatewayUrl: z.string().catch(DEFAULT_BUTLER_VOICE_GATEWAY_URL),
    apiKey: z.string().catch(''),
    voice: z.string().catch(DEFAULT_BUTLER_VOICE_ID),
    defaultAsrEnabled: z.boolean().catch(true)
  })
)

function envGatewayUrl(): string {
  const raw = process.env.BUTLER_VOICE_GATEWAY_URL?.trim()
  if (!raw) {
    return DEFAULT_BUTLER_VOICE_GATEWAY_URL
  }
  try {
    return normalizeVoiceGatewayUrl(raw)
  } catch {
    return DEFAULT_BUTLER_VOICE_GATEWAY_URL
  }
}

function envApiKey(): string {
  return process.env.BUTLER_VOICE_API_KEY?.trim() ?? ''
}

export async function readStoredButlerVoiceConfig(): Promise<StoredButlerVoiceConfig | null> {
  if (!(await store.has())) {
    return null
  }
  const raw = await store.read()
  if (raw === null) {
    return null
  }
  return storedConfigSchema.parse(JSON.parse(raw))
}

export async function hasButlerVoiceCredentials(): Promise<boolean> {
  if (envApiKey().length >= 8) {
    return true
  }
  if (!(await store.has())) {
    return false
  }
  try {
    const saved = await readStoredButlerVoiceConfig()
    return Boolean(saved && saved.apiKey.trim().length >= 8)
  } catch {
    return false
  }
}

export async function canReadButlerVoiceCredentials(): Promise<boolean> {
  if (envApiKey().length >= 8) {
    return true
  }
  return (
    (await store.has()) && (await savedCredentialUnreadable(store.envelopeFile())) === undefined
  )
}

export async function resolveButlerVoiceClientAuth(): Promise<ButlerVoiceClientSessionAuth> {
  const saved = await readStoredButlerVoiceConfig().catch(() => null)
  const gatewayUrl = normalizeVoiceGatewayUrl(saved?.gatewayUrl || envGatewayUrl())
  const apiKey = saved?.apiKey.trim() || envApiKey()
  if (!apiKey) {
    throw new Error('Butler Voice API key is not configured. Add it in Settings → Voice.')
  }
  return {
    gatewayUrl,
    apiKey: validateVoiceApiKey(apiKey),
    voice: saved?.voice.trim() || DEFAULT_BUTLER_VOICE_ID
  }
}

export async function getButlerVoiceConfigStatus(): Promise<ButlerVoiceGatewayConfigStatus> {
  const saved = await readStoredButlerVoiceConfig().catch(() => null)
  const envKey = envApiKey()
  const savedKey = saved?.apiKey.trim() ?? ''
  const activeKey = savedKey || envKey
  const gatewayUrl = saved?.gatewayUrl.trim() || envGatewayUrl()
  return {
    gatewayUrl,
    configured: activeKey.length >= 8,
    maskedApiKey: activeKey ? maskVoiceApiKey(activeKey) : '',
    voice: saved?.voice.trim() || DEFAULT_BUTLER_VOICE_ID,
    defaultAsrEnabled: saved?.defaultAsrEnabled ?? true,
    usingEnvApiKey: !savedKey && envKey.length >= 8
  }
}

export async function saveButlerVoiceConfig(input: {
  gatewayUrl?: string
  apiKey?: string
  voice?: string
  defaultAsrEnabled?: boolean
}): Promise<ButlerVoiceGatewayConfigStatus> {
  const existing = await readStoredButlerVoiceConfig().catch(() => null)
  const gatewayUrl = normalizeVoiceGatewayUrl(
    input.gatewayUrl?.trim() || existing?.gatewayUrl || envGatewayUrl()
  )
  const nextApiKey = input.apiKey !== undefined ? input.apiKey.trim() : (existing?.apiKey ?? '')
  const resolvedApiKey = nextApiKey ? validateVoiceApiKey(nextApiKey) : (existing?.apiKey ?? '')
  if (!resolvedApiKey) {
    throw new Error('Butler Voice business API key is required')
  }
  const next: StoredButlerVoiceConfig = {
    gatewayUrl,
    apiKey: resolvedApiKey,
    voice: input.voice?.trim() || existing?.voice || DEFAULT_BUTLER_VOICE_ID,
    defaultAsrEnabled: input.defaultAsrEnabled ?? existing?.defaultAsrEnabled ?? true
  }
  await store.save(JSON.stringify(next))
  return getButlerVoiceConfigStatus()
}

export async function clearButlerVoiceConfig(): Promise<ButlerVoiceGatewayConfigStatus> {
  await store.clear()
  return getButlerVoiceConfigStatus()
}
