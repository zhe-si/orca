import { errorMessage } from '../../../src/shared/errors/error-message'
import type {
  ButlerVoicePlaceOutboundCallResult,
  ButlerVoiceSignalingCredentials,
  ButlerVoiceSignalingStatus
} from '../../../src/packages/butler-voice/src'
import { OrcaVoiceCall } from '../../modules/orca-voice-call/src'
import { loadHostCatalog, peekHosts } from '../host-catalog/host-store'
import { translate } from '../i18n/mobile-i18n'
import {
  butlerVoicePlaceCall,
  butlerVoiceSignalingCredsRead,
  butlerVoiceSignalingStatusRead,
  runButlerVoiceOp
} from './mobile-butler-voice-operations'
import {
  extractSignalingHostLabel,
  mergeSignalingCandidates,
  parseNativeIncomingCall,
  waitForMobileRpcConnected
} from './mobile-butler-voice-signaling-protocol'
import {
  emitMobileVoiceSnapshot,
  type MobileNativeSignalingState
} from './mobile-butler-voice-store'
import type { MobileRpcClientLike } from './mobile-butler-voice-ws-handlers'
import { ensureAndroidVoiceCallPermissions } from './mobile-voice-permissions'
import type { OemPermissionStatus } from '../../modules/orca-voice-call/src'

export {
  extractSignalingHostLabel,
  mergeSignalingCandidates,
  parseNativeIncomingCall,
  waitForMobileRpcConnected
}

const SIGNALING_RETRY_DELAYS_MS = [2_000, 5_000, 15_000] as const

let inFlightSignalingSync: Promise<boolean> | null = null
let signalingRetryTimer: ReturnType<typeof setTimeout> | null = null
let signalingRetryCount = 0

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

export function refreshMobileKeepAliveStatus(): OemPermissionStatus | null {
  if (!OrcaVoiceCall) {
    return null
  }
  const next = OrcaVoiceCall.getOemPermissionStatus()
  emitMobileVoiceSnapshot({ keepAliveStatus: next })
  return next
}

export function dismissMobileKeepAliveBanner(): void {
  emitMobileVoiceSnapshot({ keepAliveBannerDismissed: true })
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

export function cancelMobileSignalingRetry(): void {
  if (signalingRetryTimer !== null) {
    clearTimeout(signalingRetryTimer)
    signalingRetryTimer = null
  }
  signalingRetryCount = 0
}

/**
 * Single-flight native Android Foreground Service signaling sync with bounded backoff retries.
 * Runs 100% natively in VoiceCallSignalingService.kt so backgrounding React Native never drops it.
 */
export function syncMobileSignalingKeepAlive(
  rpcClient: MobileRpcClientLike | null,
  hostId?: string | null,
  options?: { resetRetries?: boolean }
): Promise<boolean> {
  if (!rpcClient) {
    return Promise.resolve(false)
  }
  if (options?.resetRetries) {
    cancelMobileSignalingRetry()
  }
  if (inFlightSignalingSync) {
    return inFlightSignalingSync
  }
  const run = (async (): Promise<boolean> => {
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
      const started = OrcaVoiceCall.startSignalingService({
        primaryUrl: merged.primaryUrl,
        fallbackUrl: merged.fallbackUrl,
        fallbackUrls: merged.fallbackUrls,
        authHeader: creds.authHeader
      })
      if (started) {
        cancelMobileSignalingRetry()
      }
      return started
    } catch (error) {
      emitMobileVoiceSnapshot({
        signalingError: errorMessage(error)
      })
      if (signalingRetryCount < SIGNALING_RETRY_DELAYS_MS.length) {
        const delayMs = SIGNALING_RETRY_DELAYS_MS[signalingRetryCount]
        signalingRetryCount += 1
        if (signalingRetryTimer !== null) {
          clearTimeout(signalingRetryTimer)
        }
        signalingRetryTimer = setTimeout(() => {
          signalingRetryTimer = null
          void syncMobileSignalingKeepAlive(rpcClient, hostId)
        }, delayMs)
      }
      return false
    }
  })()
  inFlightSignalingSync = run
  void run.finally(() => {
    if (inFlightSignalingSync === run) {
      inFlightSignalingSync = null
    }
  })
  return run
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
