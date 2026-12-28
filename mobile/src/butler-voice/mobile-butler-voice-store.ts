import { useSyncExternalStore } from 'react'
import type { OemPermissionStatus } from '../../modules/orca-voice-call/src'
import type {
  ButlerVoiceCallPhase,
  ButlerVoiceCallSummaryResult,
  ButlerVoiceCompanionCard,
  ButlerVoiceHandoffPayload,
  ButlerVoiceIncomingCallEvent,
  ButlerVoiceMissedCallCard,
  ButlerVoiceSessionTarget,
  ButlerVoiceSignalingStatus,
  ButlerVoiceToolExecutionRecord,
  ButlerVoiceTranscriptTurn,
  HandsFreeStandbyState
} from '../../../src/packages/butler-voice/src'

export type MobileNativeSignalingState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error'

export type MobileButlerVoiceSnapshot = {
  callId: string | null
  phase: ButlerVoiceCallPhase
  target: ButlerVoiceSessionTarget | null
  muted: boolean
  expanded: boolean
  subtitle: string
  turns: ButlerVoiceTranscriptTurn[]
  toolRecords: ButlerVoiceToolExecutionRecord[]
  companionCards: ButlerVoiceCompanionCard[]
  pendingSpeechCount: number
  antiSpeakerphonePaused: boolean
  incomingCall: ButlerVoiceIncomingCallEvent | null
  missedCallCard: ButlerVoiceMissedCallCard | null
  pendingHandoff: ButlerVoiceHandoffPayload | null
  handsFree: HandsFreeStandbyState
  oemGuideOpen: boolean
  keepAliveStatus: OemPermissionStatus | null
  keepAliveBannerDismissed: boolean
  signalingState: MobileNativeSignalingState
  signalingUrl: string | null
  signalingError: string | null
  hostSignalingStatus: ButlerVoiceSignalingStatus | null
  lastSummary: ButlerVoiceCallSummaryResult | null
  errorMessage: string | null
}

export const INITIAL_HANDS_FREE: HandsFreeStandbyState = {
  active: false,
  durationMinutes: null,
  expiresAt: null,
  wakePhrases: ['小秘书', '喂秘书', '秘书', 'hey butler'],
  lastReason: null
}

export const INITIAL_MOBILE_VOICE_SNAPSHOT: MobileButlerVoiceSnapshot = {
  callId: null,
  phase: 'idle',
  target: null,
  muted: false,
  expanded: false,
  subtitle: '',
  turns: [],
  toolRecords: [],
  companionCards: [],
  pendingSpeechCount: 0,
  antiSpeakerphonePaused: false,
  incomingCall: null,
  missedCallCard: null,
  pendingHandoff: null,
  handsFree: INITIAL_HANDS_FREE,
  oemGuideOpen: false,
  keepAliveStatus: null,
  keepAliveBannerDismissed: false,
  signalingState: 'idle',
  signalingUrl: null,
  signalingError: null,
  hostSignalingStatus: null,
  lastSummary: null,
  errorMessage: null
}

let snapshot: MobileButlerVoiceSnapshot = INITIAL_MOBILE_VOICE_SNAPSHOT
const listeners = new Set<() => void>()

export function getMobileVoiceSnapshot(): MobileButlerVoiceSnapshot {
  return snapshot
}

export function preservedStandbyFields(): Pick<
  MobileButlerVoiceSnapshot,
  | 'handsFree'
  | 'keepAliveStatus'
  | 'keepAliveBannerDismissed'
  | 'signalingState'
  | 'signalingUrl'
  | 'signalingError'
  | 'hostSignalingStatus'
> {
  return {
    handsFree: snapshot.handsFree,
    keepAliveStatus: snapshot.keepAliveStatus,
    keepAliveBannerDismissed: snapshot.keepAliveBannerDismissed,
    signalingState: snapshot.signalingState,
    signalingUrl: snapshot.signalingUrl,
    signalingError: snapshot.signalingError,
    hostSignalingStatus: snapshot.hostSignalingStatus
  }
}

export function emitMobileVoiceSnapshot(patch: Partial<MobileButlerVoiceSnapshot>): void {
  snapshot = { ...snapshot, ...patch }
  for (const listener of listeners) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useMobileButlerVoiceSnapshot(): MobileButlerVoiceSnapshot {
  return useSyncExternalStore(subscribe, getMobileVoiceSnapshot, getMobileVoiceSnapshot)
}
