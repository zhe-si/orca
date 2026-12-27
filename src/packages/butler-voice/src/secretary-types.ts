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

export type ButlerVoiceCompanionCard = {
  id: string
  kind: 'research' | 'items' | 'workers' | 'summary' | 'notice'
  title: string
  summary: string
  details?: string
  items?: { id: string; title: string; status?: string; detail?: string }[]
  createdAt: number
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
