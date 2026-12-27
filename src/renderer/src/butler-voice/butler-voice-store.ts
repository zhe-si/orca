import { create } from 'zustand'
import { toast } from 'sonner'
import { errorMessage } from '#shared/errors/error-message'
import { createNonSecureContextUuid } from '#shared/identifiers/non-secure-context-uuid'
import type { RuntimeClientTarget } from '#shared/remote-runtime/host-catalog/runtime-client-target'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { translate } from '@/i18n/i18n'
import type {
  ButlerVoiceCallPhase,
  ButlerVoiceCallSummaryResult,
  ButlerVoiceCardAction,
  ButlerVoiceCompanionCard,
  ButlerVoiceHandoffPayload,
  ButlerVoiceSessionTarget,
  ButlerVoiceToolExecuteResult,
  ButlerVoiceToolExecutionRecord,
  ButlerVoiceTranscriptTurn
} from '../../../packages/butler-voice/src'
import {
  connectDesktopVoiceSession,
  subscribeDesktopVoiceEvents,
  type DesktopLiveCallRuntime
} from './butler-voice-session-mount'

export type ButlerVoiceCallStoreState = {
  callId: string | null
  phase: ButlerVoiceCallPhase
  target: ButlerVoiceSessionTarget | null
  startedAt: number | null
  muted: boolean
  drawerExpanded: boolean
  userSubtitle: string
  assistantSubtitle: string
  turns: ButlerVoiceTranscriptTurn[]
  toolRecords: ButlerVoiceToolExecutionRecord[]
  companionCards: ButlerVoiceCompanionCard[]
  pendingSpeechCount: number
  pendingHandoff: ButlerVoiceHandoffPayload | null
  lastSummary: ButlerVoiceCallSummaryResult | null
  errorMessage: string | null
}

const INITIAL_STATE: ButlerVoiceCallStoreState = {
  callId: null,
  phase: 'idle',
  target: null,
  startedAt: null,
  muted: false,
  drawerExpanded: false,
  userSubtitle: '',
  assistantSubtitle: '',
  turns: [],
  toolRecords: [],
  companionCards: [],
  pendingSpeechCount: 0,
  pendingHandoff: null,
  lastSummary: null,
  errorMessage: null
}

export const useButlerVoiceCallStore = create<ButlerVoiceCallStoreState>(() => INITIAL_STATE)

let liveCall: DesktopLiveCallRuntime | null = null
let handoffSubscriberRefs = 0
let handoffUnsubscribe: (() => void) | null = null
let handoffSubEpoch = 0

function nextCallId(): string {
  return `call_${createNonSecureContextUuid().slice(0, 12)}`
}

function appendTurn(turn: ButlerVoiceTranscriptTurn): void {
  useButlerVoiceCallStore.setState((state) => ({
    turns: [...state.turns.slice(-99), turn]
  }))
}

function appendCard(card: ButlerVoiceCompanionCard): void {
  useButlerVoiceCallStore.setState((state) => ({
    companionCards: [card, ...state.companionCards.filter((c) => c.id !== card.id)].slice(0, 16)
  }))
}

function notifySummaryOutcome(summary: ButlerVoiceCallSummaryResult): void {
  if (summary.classification === 'chitchat') {
    toast.info(
      translate(
        'butlerVoice.toast.archivedOnly',
        'Voice call archived locally (no follow-up needed).'
      )
    )
    return
  }
  if (summary.deliveredToMainSession) {
    toast.success(
      summary.deliveryMode === 'queued'
        ? translate(
            'butlerVoice.toast.summaryQueued',
            'Voice summary queued automatically for the main session.'
          )
        : translate(
            'butlerVoice.toast.summarySent',
            'Voice summary sent automatically to launch follow-up work.'
          )
    )
    return
  }
  toast.warning(
    summary.error ||
      translate(
        'butlerVoice.toast.summaryArchivedFallback',
        'Voice summary archived locally; could not deliver to main session.'
      )
  )
}

/**
 * Ref-counted singleton desktop handoff subscription so mounting multiple chat panes
 * opens only one `butlerVoice.eventsSubscribe` stream and never duplicates banners.
 */
export function subscribeDesktopButlerVoiceHandoffs(
  runtimeTarget: RuntimeClientTarget
): () => void {
  handoffSubscriberRefs += 1
  if (handoffSubscriberRefs === 1) {
    const epoch = ++handoffSubEpoch
    void subscribeDesktopVoiceEvents(runtimeTarget, { role: 'desktop' }, (event) => {
      if (event.type === 'handoff-offered' && event.handoff.direction === 'mobile-to-desktop') {
        useButlerVoiceCallStore.setState({ pendingHandoff: event.handoff })
      } else if (event.type === 'handoff-claimed') {
        useButlerVoiceCallStore.setState((state) =>
          state.pendingHandoff?.handoffId === event.handoffId ? { pendingHandoff: null } : state
        )
      }
    }).then((unsub) => {
      if (handoffSubscriberRefs === 0 || epoch !== handoffSubEpoch) {
        unsub?.()
      } else {
        handoffUnsubscribe = unsub
      }
    })
  }
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    handoffSubscriberRefs = Math.max(0, handoffSubscriberRefs - 1)
    if (handoffSubscriberRefs === 0) {
      handoffSubEpoch += 1
      handoffUnsubscribe?.()
      handoffUnsubscribe = null
    }
  }
}

async function mountDesktopCall(params: {
  callId: string
  startedAt: number
  runtimeTarget: RuntimeClientTarget
  target: ButlerVoiceSessionTarget
  resumeSessionId?: string
  fallbackTurns?: readonly ButlerVoiceTranscriptTurn[]
}): Promise<void> {
  try {
    await connectDesktopVoiceSession({
      ...params,
      getLiveCall: () => liveCall,
      setLiveCall: (next) => {
        liveCall = next
      },
      setPhase: (phase) => useButlerVoiceCallStore.setState({ phase }),
      setError: (message) =>
        useButlerVoiceCallStore.setState({ phase: 'error', errorMessage: message }),
      setUserSubtitle: (userSubtitle) => useButlerVoiceCallStore.setState({ userSubtitle }),
      setAssistantSubtitle: (assistantSubtitle) =>
        useButlerVoiceCallStore.setState({ assistantSubtitle }),
      setPendingSpeechCount: (pendingSpeechCount) =>
        useButlerVoiceCallStore.setState({ pendingSpeechCount }),
      setPendingHandoff: (pendingHandoff) => useButlerVoiceCallStore.setState({ pendingHandoff }),
      clearMatchingHandoff: (handoffId) =>
        useButlerVoiceCallStore.setState((state) =>
          state.pendingHandoff?.handoffId === handoffId ? { pendingHandoff: null } : state
        ),
      appendTurn,
      appendToolRecord: (record) =>
        useButlerVoiceCallStore.setState((state) => ({
          toolRecords: [...state.toolRecords, record]
        })),
      appendCard,
      hangUp: hangUpButlerVoiceCall
    })
  } catch (error) {
    const message = errorMessage(error)
    useButlerVoiceCallStore.setState({ phase: 'error', errorMessage: message })
    toast.error(message)
  }
}

export async function startButlerVoiceCall(
  runtimeTarget: RuntimeClientTarget,
  target: ButlerVoiceSessionTarget
): Promise<void> {
  if (liveCall) {
    await hangUpButlerVoiceCall()
  }
  const callId = nextCallId()
  const startedAt = Date.now()
  useButlerVoiceCallStore.setState({
    ...INITIAL_STATE,
    callId,
    phase: 'connecting',
    target,
    startedAt
  })
  await mountDesktopCall({ callId, startedAt, runtimeTarget, target })
}

export async function handoffDesktopCallToMobile(): Promise<void> {
  const active = liveCall
  if (!active || active.finishing) {
    return
  }
  const voiceSessionId = active.client.sessionId
  if (!voiceSessionId) {
    return
  }
  active.finishing = true
  liveCall = null
  const state = useButlerVoiceCallStore.getState()

  active.hangupController.dispose()
  active.speechGate.dispose()
  active.unsubscribeEvents?.()
  active.client.suspendForHandoff()
  await active.audio.stop().catch(() => undefined)

  try {
    await callRuntimeRpc(active.runtimeTarget, 'butlerVoice.initiateHandoff', {
      voiceSessionId,
      callId: active.callId,
      direction: 'desktop-to-mobile',
      target: active.target,
      turns: state.turns,
      toolRecords: state.toolRecords,
      companionCards: state.companionCards
    })
    useButlerVoiceCallStore.setState({ ...INITIAL_STATE })
    toast.success(
      translate(
        'butlerVoice.handoff.sentToMobile',
        'Call transferred to phone. Tap to resume within 30 seconds.'
      )
    )
  } catch (error) {
    const message = errorMessage(error)
    useButlerVoiceCallStore.setState({ ...INITIAL_STATE, errorMessage: message })
    toast.error(message)
  }
}

export async function claimDesktopHandoff(
  runtimeTarget: RuntimeClientTarget,
  handoff: ButlerVoiceHandoffPayload
): Promise<void> {
  if (liveCall) {
    await hangUpButlerVoiceCall()
  }
  const claimed = await callRuntimeRpc<ButlerVoiceHandoffPayload | null>(
    runtimeTarget,
    'butlerVoice.claimHandoff',
    { handoffId: handoff.handoffId, claimedBy: 'desktop' }
  )
  if (!claimed) {
    useButlerVoiceCallStore.setState({ pendingHandoff: null })
    toast.warning(
      translate('butlerVoice.handoff.expired', 'Voice call handoff expired before pickup.')
    )
    return
  }
  useButlerVoiceCallStore.setState({
    ...INITIAL_STATE,
    callId: claimed.callId,
    phase: 'connecting',
    target: claimed.target,
    startedAt: claimed.createdAt,
    turns: claimed.turns,
    toolRecords: claimed.toolRecords,
    companionCards: claimed.companionCards,
    pendingHandoff: null
  })
  await mountDesktopCall({
    callId: claimed.callId,
    startedAt: claimed.createdAt,
    runtimeTarget,
    target: claimed.target,
    resumeSessionId: claimed.voiceSessionId,
    fallbackTurns: claimed.turns
  })
}

export async function executeButlerVoiceCardAction(action: ButlerVoiceCardAction): Promise<void> {
  const active = liveCall
  if (!active || active.finishing) {
    return
  }
  active.hangupController.noteUserActivity()
  try {
    const result = await callRuntimeRpc<ButlerVoiceToolExecuteResult>(
      active.runtimeTarget,
      'butlerVoice.executeTool',
      {
        callId: active.callId,
        voiceSessionId: active.client.sessionId,
        toolCallId: `card_${createNonSecureContextUuid().slice(0, 8)}`,
        name: action.toolName,
        argumentsJson: action.argumentsJson,
        target: active.target
      }
    )
    useButlerVoiceCallStore.setState((state) => ({
      toolRecords: [...state.toolRecords, result.record]
    }))
    if (result.companionCard) {
      appendCard(result.companionCard)
    }
    active.client.inject(
      `老板刚在伴随卡片上点击了「${action.label}」，结果：${result.record.resultSummary}`
    )
    toast.success(result.record.resultSummary)
  } catch (error) {
    toast.error(errorMessage(error))
  }
}

export async function hangUpButlerVoiceCall(): Promise<void> {
  const active = liveCall
  if (!active || active.finishing) {
    useButlerVoiceCallStore.setState({ ...INITIAL_STATE })
    return
  }
  active.finishing = true
  liveCall = null
  useButlerVoiceCallStore.setState({ phase: 'ending' })

  active.hangupController.dispose()
  active.speechGate.dispose()
  active.unsubscribeEvents?.()
  await Promise.allSettled([active.client.close(), active.audio.stop()])

  const state = useButlerVoiceCallStore.getState()
  try {
    const summary = await callRuntimeRpc<ButlerVoiceCallSummaryResult>(
      active.runtimeTarget,
      'butlerVoice.finishCall',
      {
        callId: active.callId,
        startedAt: active.startedAt,
        endedAt: Date.now(),
        target: active.target,
        turns: state.turns,
        toolRecords: state.toolRecords
      }
    )
    useButlerVoiceCallStore.setState({ ...INITIAL_STATE, lastSummary: summary })
    notifySummaryOutcome(summary)
  } catch (error) {
    const message = errorMessage(error)
    useButlerVoiceCallStore.setState({ ...INITIAL_STATE, errorMessage: message })
    toast.error(message)
  }
}

export function toggleButlerVoiceMute(): void {
  if (!liveCall) {
    return
  }
  const nextMuted = !liveCall.client.muted
  liveCall.client.setMuted(nextMuted)
  liveCall.audio.setMicPaused(nextMuted)
  liveCall.speechGate.setMuted(nextMuted)
  useButlerVoiceCallStore.setState({ muted: nextMuted })
}

export function interruptButlerVoice(): void {
  if (!liveCall) {
    return
  }
  liveCall.hangupController.noteUserActivity()
  liveCall.client.interrupt()
  liveCall.audio.cancelResponse()
}

export function toggleButlerVoiceDrawer(): void {
  useButlerVoiceCallStore.setState((state) => ({ drawerExpanded: !state.drawerExpanded }))
}

export function dismissButlerVoiceError(): void {
  useButlerVoiceCallStore.setState({ phase: 'idle', errorMessage: null })
}
