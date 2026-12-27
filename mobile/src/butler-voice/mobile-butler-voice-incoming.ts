import { errorMessage } from '../../../src/shared/errors/error-message'
import type {
  ButlerVoiceCardAction,
  ButlerVoiceIncomingCallEvent,
  ButlerVoiceSessionTarget,
  ButlerVoiceToolExecuteResult
} from '../../../src/packages/butler-voice/src'
import { OrcaVoiceCall } from '../../modules/orca-voice-call/src'
import { translate } from '../i18n/mobile-i18n'
import type { ActiveMobileCall } from './mobile-butler-voice-mount'
import {
  butlerVoiceAnswerIncoming,
  butlerVoiceDeclineIncoming,
  butlerVoiceToolExecute,
  runButlerVoiceOp
} from './mobile-butler-voice-operations'
import { parseNativeIncomingCall, waitForMobileRpcConnected } from './mobile-butler-voice-signaling'
import { emitMobileVoiceSnapshot, getMobileVoiceSnapshot } from './mobile-butler-voice-store'
import type { MobileRpcClientLike } from './mobile-butler-voice-ws-handlers'

let answeringCallId: string | null = null

export function getAnsweringMobileCallId(): string | null {
  return answeringCallId
}

function rollbackFailedAnswer(callId: string, message: string): void {
  OrcaVoiceCall?.endCall(callId)
  OrcaVoiceCall?.setCallAudioActive(false)
  OrcaVoiceCall?.clearPendingIncomingCall?.(callId)
  const currentIncoming = getMobileVoiceSnapshot().incomingCall
  emitMobileVoiceSnapshot({
    ...(currentIncoming?.callId === callId ? { incomingCall: null } : {}),
    phase: 'error',
    errorMessage: message
  })
}

export async function runAnswerMobileIncomingCall(params: {
  rpcClient: MobileRpcClientLike
  callId: string
  fallbackCall?: ButlerVoiceIncomingCallEvent
  getActiveCallId: () => string | null
  startCall: (
    rpcClient: MobileRpcClientLike,
    target: ButlerVoiceSessionTarget,
    overrideGreeting?: string,
    existingCallId?: string
  ) => Promise<void>
}): Promise<void> {
  const { rpcClient, callId, fallbackCall, getActiveCallId, startCall } = params
  if (answeringCallId === callId || getActiveCallId() === callId) {
    return
  }
  answeringCallId = callId
  try {
    // Immediately inform native TelecomCallBridge to cancel the 25s ring timeout & incoming notification.
    OrcaVoiceCall?.answerCall(callId)
    // Wait up to 8s for foreground RPC reconnection after lock-screen/background wake before answering.
    const rpcReady = await waitForMobileRpcConnected(rpcClient, 8_000)
    if (!rpcReady) {
      rollbackFailedAnswer(
        callId,
        translate(
          'butlerVoice.mobile.answerRpcTimeout',
          'Could not reconnect to the desktop host in time to answer. Please try calling back.'
        )
      )
      return
    }
    const raw = await runButlerVoiceOp(butlerVoiceAnswerIncoming, rpcClient, { callId }).catch(
      () => null
    )
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.answerIncomingCall returns ButlerVoiceIncomingCallEvent | null.
    const answered = raw as ButlerVoiceIncomingCallEvent | null
    const nativePending = parseNativeIncomingCall(OrcaVoiceCall?.getPendingIncomingCall?.())?.call
    const snapshotIncoming = getMobileVoiceSnapshot().incomingCall
    const matchingFallback = fallbackCall?.callId === callId ? fallbackCall : null
    const matchingNativePending = nativePending?.callId === callId ? nativePending : null
    const matchingSnapshotIncoming = snapshotIncoming?.callId === callId ? snapshotIncoming : null
    const call = answered ?? matchingFallback ?? matchingNativePending ?? matchingSnapshotIncoming
    OrcaVoiceCall?.clearPendingIncomingCall?.(callId)
    if (snapshotIncoming?.callId === callId) {
      emitMobileVoiceSnapshot({ incomingCall: null, missedCallCard: null })
    } else if (call) {
      emitMobileVoiceSnapshot({ missedCallCard: null })
    }
    if (!call) {
      rollbackFailedAnswer(
        callId,
        translate(
          'butlerVoice.mobile.answerCallMissing',
          'This incoming call expired or was already handled elsewhere.'
        )
      )
      return
    }
    // Reuse switchboard/Telecom callId so hangup calls OrcaVoiceCall.endCall(callId) with exact match.
    await startCall(rpcClient, call.target, call.greeting, call.callId)
  } finally {
    if (answeringCallId === callId) {
      answeringCallId = null
    }
  }
}

export async function runDeclineMobileIncomingCall(
  rpcClient: MobileRpcClientLike,
  callId: string
): Promise<void> {
  OrcaVoiceCall?.declineCall(callId)
  OrcaVoiceCall?.clearPendingIncomingCall?.(callId)
  emitMobileVoiceSnapshot({ incomingCall: null })
  await runButlerVoiceOp(butlerVoiceDeclineIncoming, rpcClient, { callId }).catch(() => undefined)
}

export async function runMobileCardAction(
  active: ActiveMobileCall | null,
  action: ButlerVoiceCardAction
): Promise<void> {
  if (!active || active.finishing) {
    return
  }
  active.hangupController.noteUserActivity()
  try {
    const raw = await runButlerVoiceOp(butlerVoiceToolExecute, active.rpcClient, {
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
