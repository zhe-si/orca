import type { VoiceMessageItem } from './voice-protocol'

export type ButlerVoiceCallPhase =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'speaking'
  | 'tool_pending'
  | 'ending'
  | 'error'

export type ButlerVoiceSessionTarget = {
  sessionId?: string
  worktreeId?: string
  botId?: string
  agent?: string
  paneKey?: string
  transcriptPath?: string
  mode?: 'structured' | 'bridge' | 'bot'
  label?: string
}

export type ButlerVoiceGatewayConfigStatus = {
  gatewayUrl: string
  configured: boolean
  maskedApiKey: string
  voice: string
  defaultAsrEnabled: boolean
  usingEnvApiKey: boolean
}

export type ButlerVoiceClientSessionAuth = {
  gatewayUrl: string
  apiKey: string
  voice: string
}

export type ButlerVoiceConnectedDevice = {
  id: string
  remoteAddress: string
  connectedAt: number
  deviceName?: string
}

export type ButlerVoiceSignalingCredentials = {
  primaryUrl: string
  fallbackUrl?: string
  fallbackUrls?: string[]
  authHeader: string
  port: number
}

export type ButlerVoiceSignalingStatus = {
  signalingClientCount: number
  rpcSubscriberCount: number
  connectedDevices: ButlerVoiceConnectedDevice[]
  primaryUrl?: string
  fallbackUrls: string[]
  port: number
}

export type ButlerVoiceSessionBrief = {
  systemPrompt: string
  openingContext: VoiceMessageItem[]
  greeting: string
  targetSummary: string
  needsYouCount: number
  activeWorkerCount: number
  estimatedTokens: number
  builtInMs: number
}

export type ButlerVoiceCardAction = {
  id: string
  label: string
  kind: 'primary' | 'secondary' | 'destructive'
  toolName: string
  argumentsJson: string
}

export type ButlerVoiceCompanionCard = {
  id: string
  kind: 'research' | 'items' | 'workers' | 'summary' | 'notice' | 'decision'
  title: string
  summary: string
  details?: string
  items?: { id: string; title: string; status?: string; detail?: string }[]
  actions?: ButlerVoiceCardAction[]
  createdAt: number
}

export type ButlerVoiceSwitchboardConfig = {
  enabled: boolean
  /** Minimum desktop-away duration before ringing phone (default 120_000ms = 2 min). */
  awayMinMs: number
  /** Multi-bot P0 aggregation debounce window (default 18_000ms). */
  aggregationWindowMs: number
  /** Incoming ring timeout before stopping with zero redial (default 25_000ms). */
  ringTimeoutMs: number
  /** Do-not-disturb start hour in local 24h clock (default 23). */
  dndStartHour: number
  /** Do-not-disturb start minute (default 0 -> 23:00). */
  dndStartMinute: number
  /** Do-not-disturb end hour in local 24h clock (default 8). */
  dndEndHour: number
  /** Do-not-disturb end minute (default 30 -> 08:30). */
  dndEndMinute: number
  /** Silence duration before soft check-in prompt (default 90_000ms). */
  silenceTimeoutMs: number
  /** Wait after check-in prompt before graceful hangup (default 15_000ms). */
  silenceConfirmMs: number
}

export const DEFAULT_SWITCHBOARD_CONFIG: ButlerVoiceSwitchboardConfig = {
  enabled: true,
  awayMinMs: 2 * 60_000,
  aggregationWindowMs: 18_000,
  ringTimeoutMs: 25_000,
  dndStartHour: 23,
  dndStartMinute: 0,
  dndEndHour: 8,
  dndEndMinute: 30,
  silenceTimeoutMs: 90_000,
  silenceConfirmMs: 15_000
}

export type ButlerVoiceSwitchboardAgendaItem = {
  id: string
  source: 'needs_you' | 'scheduled_callback' | 'subscribed_task' | 'outbound_call'
  priority: 'P0' | 'P1'
  botId?: string
  botName?: string
  itemUid?: string
  itemNumber?: number
  worktreeId?: string
  sessionId?: string
  title: string
  summary: string
  createdAt: number
}

export type ButlerVoiceIncomingCallEvent = {
  callId: string
  callerDisplayName: string
  headline: string
  greeting: string
  agenda: ButlerVoiceSwitchboardAgendaItem[]
  ringTimeoutMs: number
  target: ButlerVoiceSessionTarget
  createdAt: number
}

export type ButlerVoiceScheduledCallback = {
  id: string
  itemUid?: string
  itemRef?: string
  botId?: string
  sessionId?: string
  worktreeId?: string
  title: string
  reason: string
  greeting?: string
  fireAt: number
  createdAt: number
  bypassDnd?: boolean
  bypassDesktopAway?: boolean
  bypassSwitchboardDisabled?: boolean
}

export type ButlerVoicePlaceOutboundCallInput = {
  title: string
  reason: string
  greeting?: string
  delaySeconds?: number
  bypassDnd?: boolean
  bypassDesktopAway?: boolean
  bypassSwitchboardDisabled?: boolean
  sessionId?: string
  worktreeId?: string
  botId?: string
  itemUid?: string
  itemRef?: string
}

export type ButlerVoicePlaceOutboundCallResult = {
  ok: boolean
  status: 'ringing' | 'scheduled' | 'injected' | 'no_device' | 'suppressed'
  callId: string
  callbackId?: string
  scheduledForMs?: number
  signalingClientCount: number
  rpcSubscriberCount: number
  connectedDevices: ButlerVoiceConnectedDevice[]
  warning?: string
  error?: string
}

export type ButlerVoiceMissedCallCard = {
  callId: string
  reason: 'declined' | 'no_answer'
  headline: string
  agendaCount: number
  summary: string
  target: ButlerVoiceSessionTarget
  createdAt: number
}

export type ButlerVoiceHandoffDirection = 'desktop-to-mobile' | 'mobile-to-desktop'

export type ButlerVoiceHandoffPayload = {
  handoffId: string
  voiceSessionId: string
  callId: string
  direction: ButlerVoiceHandoffDirection
  target: ButlerVoiceSessionTarget
  turns: ButlerVoiceTranscriptTurn[]
  toolRecords: ButlerVoiceToolExecutionRecord[]
  companionCards: ButlerVoiceCompanionCard[]
  createdAt: number
  expiresAt: number
}

export type ButlerVoiceRuntimeEvent =
  | {
      type: 'companion-card'
      callId: string
      card: ButlerVoiceCompanionCard
    }
  | {
      type: 'research-completed'
      callId: string
      jobId: string
      summaryForSpeech: string
      injected: boolean
      card: ButlerVoiceCompanionCard
    }
  | {
      type: 'call-summary-delivered'
      callId: string
      summary: ButlerVoiceCallSummaryResult
    }
  | {
      type: 'incoming-call'
      call: ButlerVoiceIncomingCallEvent
    }
  | {
      type: 'incoming-call-canceled'
      callId: string
      reason: 'answered' | 'declined' | 'no_answer' | 'superseded'
    }
  | {
      type: 'missed-call-card'
      card: ButlerVoiceMissedCallCard
    }
  | {
      type: 'handoff-offered'
      handoff: ButlerVoiceHandoffPayload
    }
  | {
      type: 'handoff-claimed'
      handoffId: string
      claimedBy: 'desktop' | 'mobile'
    }
  | {
      type: 'signaling-status'
      status: ButlerVoiceSignalingStatus
    }
  | { type: 'end' }

export type ButlerVoiceToolExecutionRecord = {
  callId: string
  toolName: string
  argsSummary: string
  resultSummary: string
  mutated: boolean
  referenceIds: string[]
  executedAt: number
}

export type ButlerVoiceTranscriptTurn = {
  role: 'user' | 'assistant'
  /** Full text received for this turn. */
  text: string
  /** For assistant turns, the exact portion actually heard by the user (PlaybackPositionTracker). */
  playedText?: string
  interrupted?: boolean
  timestamp: number
}

export type ButlerVoiceCallClassification = 'chitchat' | 'actionable'

export type ButlerVoiceSummaryDeliveryMode = 'archived_only' | 'sent' | 'queued' | 'delivery_failed'

export type ButlerVoiceCallSummaryResult = {
  classification: ButlerVoiceCallClassification
  markdown: string
  archivePath: string
  deliveredToMainSession: boolean
  deliveryMode: ButlerVoiceSummaryDeliveryMode
  error?: string
  decisions: string[]
  executedActions: string[]
  followUps: string[]
}

export type ButlerVoiceToolExecuteResult = {
  ok: boolean
  output: string
  record: ButlerVoiceToolExecutionRecord
  companionCard?: ButlerVoiceCompanionCard
  shouldEndCall?: boolean
}
