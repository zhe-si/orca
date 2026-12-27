import { getDefaultVoiceSettings } from '#shared/orca-profiles/constants'
import { BUTLER_DOUBAO_ASR_MODEL_ID } from '#shared/speech/speech-types'
import type {
  ButlerVoiceCallSummaryResult,
  ButlerVoiceClientSessionAuth,
  ButlerVoiceGatewayConfigStatus,
  ButlerVoiceHandoffPayload,
  ButlerVoiceIncomingCallEvent,
  ButlerVoiceMissedCallCard,
  ButlerVoicePlaceOutboundCallInput,
  ButlerVoicePlaceOutboundCallResult,
  ButlerVoiceRuntimeEvent,
  ButlerVoiceSessionBrief,
  ButlerVoiceSessionTarget,
  ButlerVoiceSignalingCredentials,
  ButlerVoiceSignalingStatus,
  ButlerVoiceSwitchboardConfig,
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
import { VoiceHandoffRegistry, type HandoffInitiateInput } from './handoff-registry'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'
import { ButlerVoiceSignalingServer } from './signaling-server'
import {
  ButlerVoiceSwitchboard,
  type SwitchboardDeliverySnapshot,
  type SwitchboardNotificationInput
} from './switchboard'
import { executeButlerVoiceTool } from './tool-router'

type ActiveCallRecord = {
  callId: string
  voiceSessionId: string
  target: ButlerVoiceSessionTarget
  registeredAt: number
}

type EventListener = (event: ButlerVoiceRuntimeEvent) => void

export type EventSubscriberOptions = {
  /** Only subscribers capable of ringing a phone (e.g. paired mobile RPC) count toward rpcSubscriberCount. */
  receivesIncomingCalls?: boolean
}

/**
 * Isolated runtime part for Butler Voice Secretary:
 * owns gateway config, layered session brief generation, real-time tool execution,
 * active call registry for async HTTP context injection, Secretary Switchboard P0 routing,
 * explicit outbound calls & persisted callbacks, cross-device handoff, and auto post-call wrap-up.
 */
export class VoiceSecretaryPart {
  private readonly activeCalls = new Map<string, ActiveCallRecord>()
  private readonly eventListeners = new Map<EventListener, { receivesIncomingCalls: boolean }>()
  private readonly switchboard: ButlerVoiceSwitchboard
  private readonly handoffs = new VoiceHandoffRegistry()
  private signalingServer: ButlerVoiceSignalingServer | null = null

  constructor(private readonly host: ButlerVoiceRuntimeHost) {
    this.switchboard = new ButlerVoiceSwitchboard({
      host,
      emitEvent: (event) => this.emitEvent(event),
      getDeliverySnapshot: () => this.getDeliverySnapshot(),
      getActiveCall: () => {
        for (const active of this.activeCalls.values()) {
          return active
        }
        return null
      }
    })
    // Eagerly restore persisted snooze/outbound callbacks & subscribed tasks on runtime startup.
    void this.switchboard.ensureLoaded().catch(() => undefined)
  }

  dispose(): void {
    this.switchboard.dispose()
    this.handoffs.dispose()
    this.signalingServer?.dispose()
    this.signalingServer = null
    this.activeCalls.clear()
    this.eventListeners.clear()
  }

  async getSignalingCredentials(): Promise<ButlerVoiceSignalingCredentials> {
    if (!this.signalingServer) {
      this.signalingServer = new ButlerVoiceSignalingServer({
        onClientsChanged: () => this.emitSignalingStatus()
      })
    }
    return this.signalingServer.getCredentials()
  }

  getSignalingStatus(): ButlerVoiceSignalingStatus {
    const delivery = this.getDeliverySnapshot()
    const preview = this.signalingServer?.getEndpointPreview() ?? {
      fallbackUrls: [],
      port: 0
    }
    return {
      ...delivery,
      ...(preview.primaryUrl ? { primaryUrl: preview.primaryUrl } : {}),
      fallbackUrls: preview.fallbackUrls,
      port: preview.port
    }
  }

  placeOutboundCall(
    input: ButlerVoicePlaceOutboundCallInput
  ): Promise<ButlerVoicePlaceOutboundCallResult> {
    return this.switchboard.placeOutboundCall(input)
  }

  onMobileNotification(event: SwitchboardNotificationInput): void {
    void this.switchboard.handleNotification(event).catch(() => undefined)
  }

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

  getSwitchboardConfig(): Promise<ButlerVoiceSwitchboardConfig> {
    return this.switchboard.getConfig()
  }

  saveSwitchboardConfig(
    patch: Partial<ButlerVoiceSwitchboardConfig>
  ): Promise<ButlerVoiceSwitchboardConfig> {
    return this.switchboard.saveConfig(patch)
  }

  answerIncomingCall(callId: string): ButlerVoiceIncomingCallEvent | null {
    return this.switchboard.answerIncomingCall(callId)
  }

  declineIncomingCall(callId: string): ButlerVoiceMissedCallCard | null {
    return this.switchboard.declineIncomingCall(callId)
  }

  subscribeTaskCall(input: {
    label: string
    sessionId?: string
    worktreeId?: string
    attentionKey?: string
  }): Promise<{ id: string; label: string }> {
    return this.switchboard.subscribeTaskCall(input)
  }

  initiateHandoff(input: HandoffInitiateInput): ButlerVoiceHandoffPayload {
    const payload = this.handoffs.initiate(input)
    this.emitEvent({ type: 'handoff-offered', handoff: payload })
    return payload
  }

  claimHandoff(
    handoffId: string,
    claimedBy: 'desktop' | 'mobile'
  ): ButlerVoiceHandoffPayload | null {
    const payload = this.handoffs.claim(handoffId)
    if (!payload) {
      return null
    }
    this.activeCalls.set(payload.callId, {
      callId: payload.callId,
      voiceSessionId: payload.voiceSessionId,
      target: payload.target,
      registeredAt: Date.now()
    })
    this.emitEvent({ type: 'handoff-claimed', handoffId, claimedBy })
    return payload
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
    // Prefer server-authoritative registered target so a call cannot drift across sessions mid-call.
    const authoritativeTarget = registered?.target ?? params.target
    return executeButlerVoiceTool(params.toolCallId, params.name, params.argumentsJson, {
      host: this.host,
      callId: params.callId,
      voiceSessionId,
      target: authoritativeTarget,
      emitEvent: (event) => this.emitEvent(event),
      scheduleCallback: (input) => this.switchboard.scheduleCallback(input),
      subscribeTaskCall: (input) => this.switchboard.subscribeTaskCall(input),
      placeOutboundCall: (input) => this.switchboard.placeOutboundCall(input)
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
    const registered = this.activeCalls.get(params.callId)
    const authoritativeTarget = registered?.target ?? params.target
    this.activeCalls.delete(params.callId)
    const summary = await finishButlerVoiceCall(this.host, {
      ...params,
      target: authoritativeTarget
    })
    this.emitEvent({
      type: 'call-summary-delivered',
      callId: params.callId,
      summary
    })
    return summary
  }

  subscribeEvents(listener: EventListener, options: EventSubscriberOptions = {}): () => void {
    const receivesIncomingCalls = options.receivesIncomingCalls ?? true
    this.eventListeners.set(listener, { receivesIncomingCalls })
    if (receivesIncomingCalls) {
      this.emitSignalingStatus()
    }
    return () => {
      const removed = this.eventListeners.delete(listener)
      if (removed && receivesIncomingCalls) {
        this.emitSignalingStatus()
      }
    }
  }

  private getDeliverySnapshot(): SwitchboardDeliverySnapshot {
    let rpcSubscriberCount = 0
    for (const meta of this.eventListeners.values()) {
      if (meta.receivesIncomingCalls) {
        rpcSubscriberCount += 1
      }
    }
    return {
      signalingClientCount: this.signalingServer?.getConnectedClientCount() ?? 0,
      rpcSubscriberCount,
      connectedDevices: this.signalingServer?.getConnectedDevices() ?? []
    }
  }

  private emitSignalingStatus(): void {
    const status = this.getSignalingStatus()
    this.emitEvent({ type: 'signaling-status', status })
  }

  private emitEvent(event: ButlerVoiceRuntimeEvent): void {
    this.signalingServer?.broadcast(event)
    for (const listener of this.eventListeners.keys()) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber errors so one dropped client never disrupts active calls.
      }
    }
  }
}
