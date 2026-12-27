import { getDefaultVoiceSettings } from '#shared/orca-profiles/constants'
import { BUTLER_DOUBAO_ASR_MODEL_ID } from '#shared/speech/speech-types'
import type {
  ButlerVoiceCallSummaryResult,
  ButlerVoiceClientSessionAuth,
  ButlerVoiceGatewayConfigStatus,
  ButlerVoiceRuntimeEvent,
  ButlerVoiceSessionBrief,
  ButlerVoiceSessionTarget,
  ButlerVoiceToolExecuteResult,
  ButlerVoiceToolExecutionRecord,
  ButlerVoiceTranscriptTurn
} from '../../packages/butler-voice/src'
import { buildButlerVoiceSessionBrief } from './brief-builder'
import { finishButlerVoiceCall } from './call-wrap-up'
import {
  clearButlerVoiceConfig,
  getButlerVoiceConfigStatus,
  resolveButlerVoiceClientAuth,
  saveButlerVoiceConfig
} from './gateway-config-store'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'
import { executeButlerVoiceTool } from './tool-router'

type ActiveCallRecord = {
  callId: string
  voiceSessionId: string
  target: ButlerVoiceSessionTarget
  registeredAt: number
}

type EventListener = (event: ButlerVoiceRuntimeEvent) => void

/**
 * Isolated runtime part for Butler Voice Secretary:
 * owns gateway config, layered session brief generation, real-time tool execution,
 * active call registry for async HTTP context injection, companion card event streaming,
 * and zero-click automatic post-call wrap-up.
 */
export class VoiceSecretaryPart {
  private readonly activeCalls = new Map<string, ActiveCallRecord>()
  private readonly eventListeners = new Set<EventListener>()

  constructor(private readonly host: ButlerVoiceRuntimeHost) {}

  getConfig(): Promise<ButlerVoiceGatewayConfigStatus> {
    return getButlerVoiceConfigStatus()
  }

  async saveConfig(input: {
    gatewayUrl?: string
    apiKey?: string
    voice?: string
    defaultAsrEnabled?: boolean
  }): Promise<ButlerVoiceGatewayConfigStatus> {
    const status = await saveButlerVoiceConfig(input)
    if (status.configured && status.defaultAsrEnabled) {
      const settings = this.host.getSettingsAccess()
      if (settings) {
        const current = settings.getVoiceSettings() ?? getDefaultVoiceSettings()
        if (!current.sttModel || input.defaultAsrEnabled === true) {
          settings.updateVoiceSettings({
            ...current,
            enabled: true,
            sttModel: BUTLER_DOUBAO_ASR_MODEL_ID
          })
        }
      }
    }
    return status
  }

  async clearConfig(): Promise<ButlerVoiceGatewayConfigStatus> {
    const status = await clearButlerVoiceConfig()
    const settings = this.host.getSettingsAccess()
    if (settings) {
      const current = settings.getVoiceSettings() ?? getDefaultVoiceSettings()
      if (current.sttModel === BUTLER_DOUBAO_ASR_MODEL_ID) {
        settings.updateVoiceSettings({
          ...current,
          sttModel: ''
        })
      }
    }
    return status
  }

  getClientSessionAuth(): Promise<ButlerVoiceClientSessionAuth> {
    return resolveButlerVoiceClientAuth()
  }

  buildSessionBrief(target: ButlerVoiceSessionTarget): Promise<ButlerVoiceSessionBrief> {
    return buildButlerVoiceSessionBrief(this.host, target)
  }

  registerCall(params: {
    callId: string
    voiceSessionId: string
    target: ButlerVoiceSessionTarget
  }): { registered: true } {
    this.activeCalls.set(params.callId, {
      ...params,
      registeredAt: Date.now()
    })
    return { registered: true }
  }

  executeTool(params: {
    callId: string
    voiceSessionId?: string
    toolCallId: string
    name: string
    argumentsJson: string
    target: ButlerVoiceSessionTarget
  }): Promise<ButlerVoiceToolExecuteResult> {
    const registered = this.activeCalls.get(params.callId)
    const voiceSessionId = params.voiceSessionId || registered?.voiceSessionId
    return executeButlerVoiceTool(params.toolCallId, params.name, params.argumentsJson, {
      host: this.host,
      callId: params.callId,
      voiceSessionId,
      target: params.target,
      emitEvent: (event) => this.emitEvent(event)
    })
  }

  async finishCall(params: {
    callId: string
    startedAt: number
    endedAt: number
    target: ButlerVoiceSessionTarget
    turns: readonly ButlerVoiceTranscriptTurn[]
    toolRecords: readonly ButlerVoiceToolExecutionRecord[]
  }): Promise<ButlerVoiceCallSummaryResult> {
    this.activeCalls.delete(params.callId)
    const summary = await finishButlerVoiceCall(this.host, params)
    this.emitEvent({
      type: 'call-summary-delivered',
      callId: params.callId,
      summary
    })
    return summary
  }

  subscribeEvents(listener: EventListener): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  private emitEvent(event: ButlerVoiceRuntimeEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber errors so one dropped client never disrupts active calls.
      }
    }
  }
}
