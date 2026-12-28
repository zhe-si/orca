import { requireOptionalNativeModule } from 'expo-modules-core'

export type OemBrandFamily = 'COLOROS' | 'HARMONY_MAGIC' | 'HYPEROS_MIUI' | 'ORIGINOS' | 'GENERIC'

export type OemBackgroundStep = 'primary' | 'secondary'

export type OemBackgroundActionResult = {
  launched: boolean
  direct: boolean
  copiedKeyword: string
}

export type OemPermissionSettingKey =
  | 'battery_unrestricted'
  | 'notifications'
  | 'autostart_background'
  | 'autostart_secondary'
  | 'full_screen_intent'
  | 'huawei_background_popup'

export type OemPermissionStatus = {
  ignoringBatteryOptimizations: boolean
  notificationsEnabled: boolean
  fullScreenIntentAllowed: boolean
  oemBrandFamily: OemBrandFamily
  manufacturer: string
  model: string
  sdkInt: number
  canLaunchDirectOemPrimary: boolean
  canLaunchDirectOemSecondary: boolean
  // Legacy compatibility fields populated alongside canonical fields.
  apiLevel: number
  batteryUnrestricted: boolean
  fullScreenIntentGranted: boolean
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
  reconnectSignalingNow?: () => boolean
  getSignalingState?: () => VoiceCallSignalingStateSnapshot
  getPendingIncomingCall?: () => PendingIncomingCallSnapshot | null
  clearPendingIncomingCall?: (callId: string) => boolean
  setCallAudioActive(active: boolean): boolean
  allowSpeakerphoneOverride(allow: boolean): boolean
  getAudioRouteState(): AudioRouteState
  getOemPermissionStatus(): OemPermissionStatus
  requestIgnoreBatteryOptimizations?: () => boolean
  openNotificationSettings?: () => boolean
  openFullScreenIntentSettings?: () => boolean
  openOemBackgroundSettings?: (step?: OemBackgroundStep) => OemBackgroundActionResult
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
