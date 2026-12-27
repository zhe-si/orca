import { errorMessage } from '../../../src/shared/errors/error-message'
import { OrcaVoiceCall } from '../../modules/orca-voice-call/src'
import {
  TimedHandsFreeStandby,
  type ButlerVoiceCallSummaryResult,
  type ButlerVoiceCardAction,
  type ButlerVoiceHandoffPayload,
  type ButlerVoiceIncomingCallEvent,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceSessionTarget,
  type ButlerVoiceToolExecuteResult,
  type HandsFreeDurationMinutes
} from '../../../src/packages/butler-voice/src'
import { mountMobileVoiceSession, type ActiveMobileCall } from './mobile-butler-voice-mount'
import {
  butlerVoiceAnswerIncoming,
  butlerVoiceCallFinish,
  butlerVoiceClaimHandoff,
  butlerVoiceDeclineIncoming,
  butlerVoiceInitiateHandoff,
  butlerVoiceToolExecute
} from './mobile-butler-voice-operations'
import {
  INITIAL_MOBILE_VOICE_SNAPSHOT,
  emitMobileVoiceSnapshot,
  getMobileVoiceSnapshot,
  useMobileButlerVoiceSnapshot
} from './mobile-butler-voice-store'
import type { MobileRpcClientLike } from './mobile-butler-voice-ws-handlers'

export { useMobileButlerVoiceSnapshot }

let activeMobileCall: ActiveMobileCall | null = null
let boundRpcClient: MobileRpcClientLike | null = null
let nativeListenersBound = false
let callSeq = 0

function createCallId(): string {
  callSeq += 1
  return `mcall_${Date.now().toString(36)}_${callSeq}`
}

const handsFreeStandby = new TimedHandsFreeStandby({
  onStateChange: (handsFree) => emitMobileVoiceSnapshot({ handsFree }),
  onWakeTriggered: () => {
    if (boundRpcClient && !activeMobileCall) {
      void startMobileButlerVoiceCall(boundRpcClient, { mode: 'structured' })
    }
  },
  onReleaseMic: () => {
    OrcaVoiceCall?.setCallAudioActive(false)
  }
})

function bindNativeCallListeners(): void {
  if (nativeListenersBound || !OrcaVoiceCall) {
    return
  }
  nativeListenersBound = true
  OrcaVoiceCall.registerTelecom()

  OrcaVoiceCall.addListener('onAudioRouteGuarded', () => {
    handsFreeStandby.onHeadsetRemoved()
    if (activeMobileCall && !activeMobileCall.finishing) {
      activeMobileCall.audio.flush()
      activeMobileCall.audio.setMuted(true)
      activeMobileCall.wsClient.setMuted(true)
      activeMobileCall.speechGate.setMuted(true)
      emitMobileVoiceSnapshot({ muted: true, antiSpeakerphonePaused: true })
    }
  })

  OrcaVoiceCall.addListener('onCallDisconnected', () => {
    if (activeMobileCall && !activeMobileCall.finishing) {
      activeMobileCall.hangupController.triggerHeadsetDisconnect()
    }
  })

  OrcaVoiceCall.addListener('onIncomingCallAnswered', (payload) => {
    const callId = typeof payload.callId === 'string' ? payload.callId : ''
    if (callId && boundRpcClient) {
      void answerMobileIncomingCall(boundRpcClient, callId)
    }
  })

  OrcaVoiceCall.addListener('onIncomingCallDeclined', (payload) => {
    const callId = typeof payload.callId === 'string' ? payload.callId : ''
    if (callId && boundRpcClient) {
      void declineMobileIncomingCall(boundRpcClient, callId)
    }
  })

  OrcaVoiceCall.addListener('onAssistantWake', () => {
    if (boundRpcClient && !activeMobileCall) {
      void startMobileButlerVoiceCall(boundRpcClient, { mode: 'structured' })
    }
  })
}

/** Subscribes to host-level Switchboard incoming calls & desktop-to-mobile handoffs. */
export function attachMobileButlerVoiceRpc(rpcClient: MobileRpcClientLike): () => void {
  boundRpcClient = rpcClient
  bindNativeCallListeners()
  return rpcClient.subscribe('butlerVoice.eventsSubscribe', {}, (raw) => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: butlerVoice.eventsSubscribe emits validated ButlerVoiceRuntimeEvent envelopes.
    const event = raw as ButlerVoiceRuntimeEvent
    const current = getMobileVoiceSnapshot()
    if (event.type === 'incoming-call') {
      emitMobileVoiceSnapshot({ incomingCall: event.call })
      OrcaVoiceCall?.presentIncomingCall(
        event.call.callId,
        event.call.callerDisplayName,
        event.call.headline,
        event.call.ringTimeoutMs
      )
    } else if (
      event.type === 'incoming-call-canceled' &&
      current.incomingCall?.callId === event.callId
    ) {
      emitMobileVoiceSnapshot({ incomingCall: null })
    } else if (event.type === 'missed-call-card') {
      emitMobileVoiceSnapshot({ incomingCall: null, missedCallCard: event.card })
    } else if (
      event.type === 'handoff-offered' &&
      event.handoff.direction === 'desktop-to-mobile'
    ) {
      emitMobileVoiceSnapshot({ pendingHandoff: event.handoff })
    } else if (
      event.type === 'handoff-claimed' &&
      current.pendingHandoff?.handoffId === event.handoffId
    ) {
      emitMobileVoiceSnapshot({ pendingHandoff: null })
    }
  })
}

export async function startMobileButlerVoiceCall(
  rpcClient: MobileRpcClientLike,
  target: ButlerVoiceSessionTarget,
  overrideGreeting?: string
): Promise<void> {
  boundRpcClient = rpcClient
  bindNativeCallListeners()
  if (handsFreeStandby.getState().active) {
    handsFreeStandby.stop('woke')
  }
  if (activeMobileCall) {
    await hangUpMobileButlerVoiceCall()
  }
  const callId = createCallId()
  const startedAt = Date.now()
  emitMobileVoiceSnapshot({
    ...INITIAL_MOBILE_VOICE_SNAPSHOT,
    callId,
    phase: 'connecting',
    target,
    handsFree: handsFreeStandby.getState()
  })
  await mountMobileVoiceSession({
    callId,
    startedAt,
    rpcClient,
    target,
    overrideGreeting,
    getActiveCall: () => activeMobileCall,
    setActiveCall: (next) => {
      activeMobileCall = next
    },
    hangUp: hangUpMobileButlerVoiceCall
  })
}

export async function answerMobileIncomingCall(
  rpcClient: MobileRpcClientLike,
  callId: string
): Promise<void> {
  const raw = await butlerVoiceAnswerIncoming.run(rpcClient, { callId }).catch(() => null)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.answerIncomingCall returns ButlerVoiceIncomingCallEvent | null.
  const call = (raw as ButlerVoiceIncomingCallEvent | null) ?? getMobileVoiceSnapshot().incomingCall
  emitMobileVoiceSnapshot({ incomingCall: null, missedCallCard: null })
  if (call) {
    await startMobileButlerVoiceCall(rpcClient, call.target, call.greeting)
  }
}

export async function declineMobileIncomingCall(
  rpcClient: MobileRpcClientLike,
  callId: string
): Promise<void> {
  OrcaVoiceCall?.declineCall(callId)
  emitMobileVoiceSnapshot({ incomingCall: null })
  await butlerVoiceDeclineIncoming.run(rpcClient, { callId }).catch(() => undefined)
}

export async function claimMobileButlerVoiceHandoff(
  rpcClient: MobileRpcClientLike,
  handoff: ButlerVoiceHandoffPayload
): Promise<void> {
  boundRpcClient = rpcClient
  bindNativeCallListeners()
  if (activeMobileCall) {
    await hangUpMobileButlerVoiceCall()
  }
  const raw = await butlerVoiceClaimHandoff
    .run(rpcClient, { handoffId: handoff.handoffId, claimedBy: 'mobile' })
    .catch(() => null)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.claimHandoff returns ButlerVoiceHandoffPayload | null.
  const claimed = raw as ButlerVoiceHandoffPayload | null
  if (!claimed) {
    emitMobileVoiceSnapshot({ pendingHandoff: null })
    return
  }
  emitMobileVoiceSnapshot({
    ...INITIAL_MOBILE_VOICE_SNAPSHOT,
    callId: claimed.callId,
    phase: 'connecting',
    target: claimed.target,
    turns: claimed.turns,
    toolRecords: claimed.toolRecords,
    companionCards: claimed.companionCards,
    pendingHandoff: null,
    handsFree: handsFreeStandby.getState()
  })
  await mountMobileVoiceSession({
    callId: claimed.callId,
    startedAt: claimed.createdAt,
    rpcClient,
    target: claimed.target,
    resumeSessionId: claimed.voiceSessionId,
    getActiveCall: () => activeMobileCall,
    setActiveCall: (next) => {
      activeMobileCall = next
    },
    hangUp: hangUpMobileButlerVoiceCall
  })
}

export async function handoffMobileCallToDesktop(): Promise<void> {
  const active = activeMobileCall
  if (!active || active.finishing) {
    return
  }
  const voiceSessionId = active.wsClient.sessionId
  if (!voiceSessionId) {
    return
  }
  active.finishing = true
  activeMobileCall = null
  const current = getMobileVoiceSnapshot()
  active.hangupController.dispose()
  active.speechGate.dispose()
  active.unsubscribeEvents?.()
  active.wsClient.suspendForHandoff()
  active.audio.stop()
  OrcaVoiceCall?.setCallAudioActive(false)

  await butlerVoiceInitiateHandoff
    .run(active.rpcClient, {
      voiceSessionId,
      callId: active.callId,
      direction: 'mobile-to-desktop',
      target: active.target,
      turns: current.turns,
      toolRecords: current.toolRecords,
      companionCards: current.companionCards
    })
    .catch(() => undefined)
  emitMobileVoiceSnapshot({
    ...INITIAL_MOBILE_VOICE_SNAPSHOT,
    handsFree: handsFreeStandby.getState()
  })
}

export async function executeMobileButlerVoiceCardAction(
  action: ButlerVoiceCardAction
): Promise<void> {
  const active = activeMobileCall
  if (!active || active.finishing) {
    return
  }
  active.hangupController.noteUserActivity()
  try {
    const raw = await butlerVoiceToolExecute.run(active.rpcClient, {
      callId: active.callId,
      voiceSessionId: active.wsClient.sessionId,
      toolCallId: `mcard_${Date.now().toString(36)}`,
      name: action.toolName,
      argumentsJson: action.argumentsJson,
      target: active.target
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.executeTool returns ButlerVoiceToolExecuteResult.
    const result = raw as ButlerVoiceToolExecuteResult
    const current = getMobileVoiceSnapshot()
    emitMobileVoiceSnapshot({
      toolRecords: [...current.toolRecords, result.record],
      ...(result.companionCard
        ? {
            companionCards: [
              result.companionCard,
              ...current.companionCards.filter((c) => c.id !== result.companionCard!.id)
            ].slice(0, 12)
          }
        : {})
    })
    active.wsClient.inject(
      `老板刚在手机卡片上点了「${action.label}」，结果：${result.record.resultSummary}`
    )
  } catch (error) {
    emitMobileVoiceSnapshot({ errorMessage: errorMessage(error) })
  }
}

export async function hangUpMobileButlerVoiceCall(): Promise<void> {
  const active = activeMobileCall
  if (!active || active.finishing) {
    emitMobileVoiceSnapshot({
      ...INITIAL_MOBILE_VOICE_SNAPSHOT,
      handsFree: handsFreeStandby.getState()
    })
    return
  }
  active.finishing = true
  activeMobileCall = null
  emitMobileVoiceSnapshot({ phase: 'ending', antiSpeakerphonePaused: false })

  active.hangupController.dispose()
  active.speechGate.dispose()
  active.unsubscribeEvents?.()
  active.audio.stop()
  OrcaVoiceCall?.endCall(active.callId)
  OrcaVoiceCall?.setCallAudioActive(false)
  await active.wsClient.close().catch(() => undefined)

  const current = getMobileVoiceSnapshot()
  try {
    const raw = await butlerVoiceCallFinish.run(active.rpcClient, {
      callId: active.callId,
      startedAt: active.startedAt,
      endedAt: Date.now(),
      target: active.target,
      turns: current.turns,
      toolRecords: current.toolRecords
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.finishCall returns ButlerVoiceCallSummaryResult.
    const lastSummary = raw as ButlerVoiceCallSummaryResult
    emitMobileVoiceSnapshot({
      ...INITIAL_MOBILE_VOICE_SNAPSHOT,
      handsFree: handsFreeStandby.getState(),
      lastSummary
    })
  } catch (error) {
    emitMobileVoiceSnapshot({
      ...INITIAL_MOBILE_VOICE_SNAPSHOT,
      handsFree: handsFreeStandby.getState(),
      errorMessage: errorMessage(error)
    })
  }
}

export function toggleMobileButlerVoiceMute(): void {
  if (!activeMobileCall) {
    return
  }
  const nextMuted = !activeMobileCall.wsClient.muted
  activeMobileCall.wsClient.setMuted(nextMuted)
  activeMobileCall.audio.setMuted(nextMuted)
  activeMobileCall.speechGate.setMuted(nextMuted)
  emitMobileVoiceSnapshot({ muted: nextMuted })
}

export function allowMobileSpeakerphoneAndResume(): void {
  if (!activeMobileCall) {
    return
  }
  OrcaVoiceCall?.allowSpeakerphoneOverride(true)
  activeMobileCall.wsClient.setMuted(false)
  activeMobileCall.audio.setMuted(false)
  activeMobileCall.speechGate.setMuted(false)
  emitMobileVoiceSnapshot({ muted: false, antiSpeakerphonePaused: false })
}

export function interruptMobileButlerVoice(): void {
  if (!activeMobileCall) {
    return
  }
  activeMobileCall.hangupController.noteUserActivity()
  activeMobileCall.wsClient.interrupt()
  activeMobileCall.audio.flush()
}

export function toggleMobileButlerVoiceExpanded(): void {
  emitMobileVoiceSnapshot({ expanded: !getMobileVoiceSnapshot().expanded })
}

export function dismissMobileButlerVoiceError(): void {
  emitMobileVoiceSnapshot({ phase: 'idle', errorMessage: null })
}

export function dismissMobileMissedCallCard(): void {
  emitMobileVoiceSnapshot({ missedCallCard: null })
}

export function startTimedHandsFreeStandby(minutes: HandsFreeDurationMinutes): void {
  bindNativeCallListeners()
  handsFreeStandby.start(minutes)
}

export function stopTimedHandsFreeStandby(): void {
  handsFreeStandby.stop('manual')
}

export function setMobileOemGuideOpen(open: boolean): void {
  emitMobileVoiceSnapshot({ oemGuideOpen: open })
}
