import {
  isPrivateOrLoopbackHost,
  type ButlerVoicePlaceOutboundCallResult,
  type ButlerVoiceSignalingCredentials,
  type ButlerVoiceSignalingStatus
} from '../../../src/packages/butler-voice/src'
import { OrcaVoiceCall } from '../../modules/orca-voice-call/src'
import { translate } from '../i18n/mobile-i18n'
import { loadHostCatalog, peekHosts } from '../host-catalog/host-store'
import {
  butlerVoicePlaceCall,
  butlerVoiceSignalingCredsRead,
  butlerVoiceSignalingStatusRead,
  runButlerVoiceOp
} from './mobile-butler-voice-operations'
import {
  emitMobileVoiceSnapshot,
  type MobileNativeSignalingState
} from './mobile-butler-voice-store'
import type { MobileRpcClientLike } from './mobile-butler-voice-ws-handlers'
import { ensureAndroidVoiceCallPermissions } from './mobile-voice-permissions'

function normalizeSignalingState(raw: unknown): MobileNativeSignalingState {
  switch (raw) {
    case 'connecting':
    case 'connected':
    case 'reconnecting':
    case 'error':
      return raw
    default:
      return 'idle'
  }
}

export function applyNativeSignalingStatePayload(payload: Record<string, unknown>): void {
  const state = normalizeSignalingState(payload.state)
  const activeUrl =
    typeof payload.activeUrl === 'string' && payload.activeUrl.trim() ? payload.activeUrl : null
  const message =
    typeof payload.message === 'string' && payload.message.trim()
      ? payload.message
      : typeof payload.lastError === 'string' && payload.lastError.trim()
        ? payload.lastError
        : null
  emitMobileVoiceSnapshot({
    signalingState: state,
    signalingUrl: activeUrl,
    signalingError: state === 'connected' ? null : message
  })
}

export function syncInitialNativeSignalingState(): void {
  const nativeSnapshot = OrcaVoiceCall?.getSignalingState?.()
  if (!nativeSnapshot) {
    return
  }
  applyNativeSignalingStatePayload(nativeSnapshot)
}

async function resolvePairedHostEndpoint(hostId?: string | null): Promise<string | null> {
  if (!hostId) {
    return null
  }
  const cached = peekHosts()?.find((entry) => entry.id === hostId)
  if (cached?.endpoint) {
    return cached.endpoint
  }
  try {
    const catalog = await loadHostCatalog()
    return catalog.find((entry) => entry.id === hostId)?.endpoint ?? null
  } catch {
    return null
  }
}

function buildHostEndpointSignalingUrl(endpoint: string | null, port: number): string | null {
  if (!endpoint || port <= 0) {
    return null
  }
  try {
    const parsed = new URL(endpoint)
    if (!isPrivateOrLoopbackHost(parsed.hostname)) {
      return null
    }
    return `ws://${parsed.hostname}:${port}/v1/butler-voice/signaling`
  } catch {
    return null
  }
}

export function mergeSignalingCandidates(
  creds: ButlerVoiceSignalingCredentials,
  pairedHostEndpoint: string | null
): { primaryUrl: string; fallbackUrl?: string; fallbackUrls: string[] } {
  const seen = new Set<string>([creds.primaryUrl])
  const fallbackUrls: string[] = []
  const append = (candidate: string | null | undefined): void => {
    const clean = candidate?.trim()
    if (!clean || seen.has(clean)) {
      return
    }
    seen.add(clean)
    fallbackUrls.push(clean)
  }
  for (const url of creds.fallbackUrls ?? []) {
    append(url)
  }
  append(creds.fallbackUrl)
  // Always include the exact paired RPC endpoint IP as a proven-reachable candidate.
  append(buildHostEndpointSignalingUrl(pairedHostEndpoint, creds.port))
  return {
    primaryUrl: creds.primaryUrl,
    ...(fallbackUrls[0] ? { fallbackUrl: fallbackUrls[0] } : {}),
    fallbackUrls
  }
}

/**
 * Starts or refreshes the native Android Foreground Service WebSocket signaling channel.
 * Runs 100% natively in VoiceCallSignalingService.kt so backgrounding React Native never drops it.
 */
export async function syncMobileSignalingKeepAlive(
  rpcClient: MobileRpcClientLike | null,
  hostId?: string | null
): Promise<boolean> {
  if (!rpcClient) {
    return false
  }
  void refreshMobileHostSignalingStatus(rpcClient)
  if (!OrcaVoiceCall) {
    return false
  }
  await ensureAndroidVoiceCallPermissions()
  try {
    const raw = await runButlerVoiceOp(butlerVoiceSignalingCredsRead, rpcClient, undefined)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: butlerVoice.getSignalingCredentials returns ButlerVoiceSignalingCredentials.
    const creds = raw as ButlerVoiceSignalingCredentials
    const pairedEndpoint = await resolvePairedHostEndpoint(hostId)
    const merged = mergeSignalingCandidates(creds, pairedEndpoint)
    return OrcaVoiceCall.startSignalingService({
      primaryUrl: merged.primaryUrl,
      fallbackUrl: merged.fallbackUrl,
      fallbackUrls: merged.fallbackUrls,
      authHeader: creds.authHeader
    })
  } catch {
    return false
  }
}

export async function refreshMobileHostSignalingStatus(
  rpcClient: MobileRpcClientLike | null
): Promise<ButlerVoiceSignalingStatus | null> {
  if (!rpcClient) {
    return null
  }
  try {
    const raw = await runButlerVoiceOp(butlerVoiceSignalingStatusRead, rpcClient, undefined)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: butlerVoice.getSignalingStatus returns ButlerVoiceSignalingStatus.
    const status = raw as ButlerVoiceSignalingStatus
    emitMobileVoiceSnapshot({ hostSignalingStatus: status })
    return status
  } catch {
    return null
  }
}

export async function triggerMobileTestIncomingCall(
  rpcClient: MobileRpcClientLike | null
): Promise<ButlerVoicePlaceOutboundCallResult> {
  if (!rpcClient) {
    return {
      ok: false,
      status: 'no_device',
      callId: '',
      signalingClientCount: 0,
      rpcSubscriberCount: 0,
      connectedDevices: [],
      error: translate(
        'butlerVoice.mobile.testCallHostDisconnected',
        'Not connected to a desktop host; unable to place a test call.'
      )
    }
  }
  const raw = await runButlerVoiceOp(butlerVoicePlaceCall, rpcClient, {
    title: translate('butlerVoice.mobile.testCallTitle', 'Switchboard Test Call'),
    reason: translate(
      'butlerVoice.mobile.testCallReason',
      'One-tap test call from phone to verify ringing and voice answer flow.'
    ),
    greeting: translate(
      'butlerVoice.mobile.testCallGreeting',
      'Boss, this is a one-tap test call from your phone. Hearing me confirms your keep-alive incoming call channel is working.'
    )
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: butlerVoice.placeCall returns ButlerVoicePlaceOutboundCallResult.
  return raw as ButlerVoicePlaceOutboundCallResult
}
