import { requireOptionalNativeModule } from 'expo-modules-core'

export type OemPermissionSettingKey =
  | 'battery_unrestricted'
  | 'autostart_background'
  | 'full_screen_intent'
  | 'huawei_background_popup'

export type OemPermissionStatus = {
  manufacturer: string
  apiLevel: number
  batteryUnrestricted: boolean
  fullScreenIntentGranted: boolean
  notificationsEnabled: boolean
  isHuawei: boolean
  isOnePlus: boolean
}

export type AudioRouteState = {
  hasHeadset: boolean
  activeDeviceName: string
  antiSpeakerphoneActive: boolean
  speakerOverride: boolean
}

export type VoiceCallSignalingConfig = {
  primaryUrl: string
  fallbackUrl?: string
  fallbackUrls?: string[]
  authHeader?: string
}

export type VoiceCallSignalingStateSnapshot = {
  state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'
  activeUrl: string
  candidateCount: number
  lastError: string
  connectedAtMs: number
}

export type PendingIncomingCallSnapshot = {
  callId: string
  callerName: string
  headline: string
  greeting: string
  ringTimeoutMs: number
  targetJson: string
  answered: boolean
  createdAtMs: number
}

export type OrcaVoiceCallNativeModule = {
  registerTelecom(): boolean
  presentIncomingCall(
    callId: string,
    callerName: string,
    headline: string,
    ringTimeoutMs: number
  ): boolean
  answerCall(callId: string): boolean
  declineCall(callId: string): boolean
  endCall(callId: string): boolean
  startSignalingService(config: VoiceCallSignalingConfig): boolean
  stopSignalingService(): boolean
  getSignalingState?: () => VoiceCallSignalingStateSnapshot
  getPendingIncomingCall?: () => PendingIncomingCallSnapshot | null
  clearPendingIncomingCall?: (callId: string) => boolean
  setCallAudioActive(active: boolean): boolean
  allowSpeakerphoneOverride(allow: boolean): boolean
  getAudioRouteState(): AudioRouteState
  getOemPermissionStatus(): OemPermissionStatus
  openOemPermissionSetting(key: OemPermissionSettingKey): boolean
  addListener(
    eventName: string,
    listener: (payload: Record<string, unknown>) => void
  ): {
    remove: () => void
  }
}

/** Null off Android and in binaries built before orca-voice-call existed. */
export const OrcaVoiceCall = requireOptionalNativeModule<OrcaVoiceCallNativeModule>('OrcaVoiceCall')
