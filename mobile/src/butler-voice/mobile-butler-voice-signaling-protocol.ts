import {
  isPrivateOrLoopbackHost,
  type ButlerVoiceIncomingCallEvent,
  type ButlerVoiceSessionTarget,
  type ButlerVoiceSignalingCredentials
} from '../../../src/packages/butler-voice/src'
import type { MobileRpcClientLike } from './mobile-butler-voice-ws-handlers'

export function extractSignalingHostLabel(url: string | null | undefined): string | null {
  if (!url) {
    return null
  }
  try {
    return new URL(url).hostname || null
  } catch {
    return null
  }
}

export function parseNativeIncomingCall(
  payload: Record<string, unknown> | null | undefined
): { call: ButlerVoiceIncomingCallEvent; answered: boolean } | null {
  if (!payload) {
    return null
  }
  const callId = typeof payload.callId === 'string' ? payload.callId.trim() : ''
  if (!callId) {
    return null
  }
  const callerDisplayName =
    typeof payload.callerName === 'string' && payload.callerName.trim()
      ? payload.callerName.trim()
      : 'Orca 秘书总机'
  const headline =
    typeof payload.headline === 'string' && payload.headline.trim()
      ? payload.headline.trim()
      : '有重要事项需要你拍板'
  const greeting =
    typeof payload.greeting === 'string' && payload.greeting.trim()
      ? payload.greeting.trim()
      : `老板，${headline}。现在方便聊两句吗？`
  const ringTimeoutMs =
    typeof payload.ringTimeoutMs === 'number' && Number.isFinite(payload.ringTimeoutMs)
      ? payload.ringTimeoutMs
      : 25_000
  const createdAt =
    typeof payload.createdAtMs === 'number' && Number.isFinite(payload.createdAtMs)
      ? payload.createdAtMs
      : Date.now()
  let target: ButlerVoiceSessionTarget = { label: callerDisplayName }
  if (typeof payload.targetJson === 'string' && payload.targetJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(payload.targetJson)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = Object.fromEntries(Object.entries(parsed))
        target = {
          ...(typeof obj.sessionId === 'string' ? { sessionId: obj.sessionId } : {}),
          ...(typeof obj.worktreeId === 'string' ? { worktreeId: obj.worktreeId } : {}),
          ...(typeof obj.botId === 'string' ? { botId: obj.botId } : {}),
          ...(typeof obj.agent === 'string' ? { agent: obj.agent } : {}),
          ...(typeof obj.paneKey === 'string' ? { paneKey: obj.paneKey } : {}),
          ...(typeof obj.transcriptPath === 'string' ? { transcriptPath: obj.transcriptPath } : {}),
          ...(obj.mode === 'structured' || obj.mode === 'bridge' || obj.mode === 'bot'
            ? { mode: obj.mode }
            : {}),
          label: typeof obj.label === 'string' ? obj.label : callerDisplayName
        }
      }
    } catch {
      // Keep default target if malformed.
    }
  }
  return {
    answered: payload.answered === true,
    call: {
      callId,
      callerDisplayName,
      headline,
      greeting,
      agenda: [],
      ringTimeoutMs,
      target,
      createdAt
    }
  }
}

/**
 * Waits for the foreground RPC transport to reconnect (e.g. right after answering a lock-screen call
 * when the phone was backgrounded >5s). Triggers an immediate foreground redial nudge.
 */
export function waitForMobileRpcConnected(
  rpcClient: MobileRpcClientLike,
  timeoutMs = 8_000
): Promise<boolean> {
  if (!rpcClient.getState || rpcClient.getState() === 'connected') {
    return Promise.resolve(true)
  }
  rpcClient.notifyForeground?.('app-resume')
  if (!rpcClient.onStateChange) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    let settled = false
    let unsub: (() => void) | null = null
    const finish = (ok: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      unsub?.()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(rpcClient.getState?.() === 'connected'), timeoutMs)
    unsub =
      rpcClient.onStateChange?.((state) => {
        if (state === 'connected') {
          finish(true)
        }
      }) ?? null
    if (rpcClient.getState?.() === 'connected') {
      finish(true)
    }
  })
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
