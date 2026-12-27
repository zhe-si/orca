import { useSyncExternalStore } from 'react'
import { errorMessage } from '../../../src/shared/errors/error-message'
import type { RpcClient } from '../transport/rpc/rpc-client-contract'
import {
  BUTLER_VOICE_TOOLS,
  ButlerVoiceWsClient,
  IdleSpeechGate,
  PlaybackPositionTracker,
  VOICE_DIALOGUE_MODEL_ID,
  VOICE_OUTPUT_SAMPLE_RATE,
  type ButlerVoiceCallPhase,
  type ButlerVoiceCallSummaryResult,
  type ButlerVoiceClientHandlers,
  type ButlerVoiceClientSessionAuth,
  type ButlerVoiceCompanionCard,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceSessionBrief,
  type ButlerVoiceSessionTarget,
  type ButlerVoiceToolExecuteResult,
  type ButlerVoiceToolExecutionRecord,
  type ButlerVoiceTranscriptTurn
} from '../../../src/packages/butler-voice/src'
import {
  butlerVoiceAuthRead,
  butlerVoiceBriefRead,
  butlerVoiceCallFinish,
  butlerVoiceCallRegister,
  butlerVoiceToolExecute
} from './mobile-butler-voice-operations'
import {
  createMobileVoiceAudioBridge,
  type MobileVoiceAudioBridge
} from './mobile-voice-audio-bridge'

export type MobileButlerVoiceSnapshot = {
  callId: string | null
  phase: ButlerVoiceCallPhase
  target: ButlerVoiceSessionTarget | null
  startedAt: number | null
  muted: boolean
  expanded: boolean
  subtitle: string
  turns: ButlerVoiceTranscriptTurn[]
  toolRecords: ButlerVoiceToolExecutionRecord[]
  companionCards: ButlerVoiceCompanionCard[]
  pendingSpeechCount: number
  lastSummary: ButlerVoiceCallSummaryResult | null
  errorMessage: string | null
}

const INITIAL_SNAPSHOT: MobileButlerVoiceSnapshot = {
  callId: null,
  phase: 'idle',
  target: null,
  startedAt: null,
  muted: false,
  expanded: false,
  subtitle: '',
  turns: [],
  toolRecords: [],
  companionCards: [],
  pendingSpeechCount: 0,
  lastSummary: null,
  errorMessage: null
}

let snapshot: MobileButlerVoiceSnapshot = INITIAL_SNAPSHOT
const listeners = new Set<() => void>()

function emitSnapshot(next: Partial<MobileButlerVoiceSnapshot>): void {
  snapshot = { ...snapshot, ...next }
  for (const listener of listeners) {
    listener()
  }
}

export function useMobileButlerVoiceSnapshot(): MobileButlerVoiceSnapshot {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => snapshot
  )
}

type ActiveMobileCall = {
  callId: string
  rpcClient: RpcClient
  target: ButlerVoiceSessionTarget
  startedAt: number
  wsClient: ButlerVoiceWsClient
  audio: MobileVoiceAudioBridge
  tracker: PlaybackPositionTracker
  speechGate: IdleSpeechGate
  unsubscribeEvents: (() => void) | null
  activeResponseText: string
  finishing: boolean
}

let activeMobileCall: ActiveMobileCall | null = null

function createCallId(): string {
  return `mcall_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function createMobileVoiceWsHandlers(deps: {
  callId: string
  rpcClient: MobileRpcClientLike
  target: ButlerVoiceSessionTarget
  audio: MobileVoiceAudioBridge
  tracker: PlaybackPositionTracker
  speechGate: IdleSpeechGate
  getWsClient: () => ButlerVoiceWsClient
}): ButlerVoiceClientHandlers {
  const { callId, rpcClient, target, audio, tracker, speechGate, getWsClient } = deps
  return {
    onStateChange: (state) => {
      if (!activeMobileCall || activeMobileCall.callId !== callId) {
        return
      }
      speechGate.setSessionState(state)
      if (state === 'listening' || state === 'speaking' || state === 'tool_pending') {
        emitSnapshot({ phase: state })
      }
    },
    onTranscriptStarted: () => {
      speechGate.noteUserSpeechStarted()
    },
    onTranscriptDelta: (_id, text) => {
      speechGate.noteUserSpeechDelta()
      emitSnapshot({ subtitle: text })
    },
    onTranscriptCompleted: (_id, text) => {
      speechGate.noteUserSpeechCompleted()
      const clean = text.trim()
      if (clean) {
        emitSnapshot({
          subtitle: clean,
          turns: [
            ...snapshot.turns.slice(-99),
            { role: 'user', text: clean, timestamp: Date.now() }
          ]
        })
      }
    },
    onResponseCreated: (responseId) => {
      if (!activeMobileCall || activeMobileCall.callId !== callId) {
        return
      }
      activeMobileCall.activeResponseText = ''
      tracker.beginResponse(responseId)
      audio.flush()
    },
    onResponseTextDelta: (responseId, delta) => {
      if (!activeMobileCall || activeMobileCall.callId !== callId) {
        return
      }
      activeMobileCall.activeResponseText += delta
      tracker.appendText(responseId, delta)
      emitSnapshot({ subtitle: activeMobileCall.activeResponseText })
    },
    onResponseTextDone: (responseId, text) => {
      if (!activeMobileCall || activeMobileCall.callId !== callId) {
        return
      }
      activeMobileCall.activeResponseText = text
      tracker.finishText(responseId, text)
      emitSnapshot({ subtitle: text })
    },
    onResponseAudioStarted: (responseId) => {
      tracker.moreAudio(responseId)
    },
    onResponseAudioDone: (responseId, samples) => {
      tracker.finishAudio(responseId, samples)
    },
    onAudioChunk: (chunk) => {
      audio.playChunk(chunk)
    },
    onResponseDone: (responseId) => {
      if (!activeMobileCall || activeMobileCall.callId !== callId) {
        return
      }
      tracker.completeResponse(responseId)
      const text = activeMobileCall.activeResponseText.trim()
      if (text) {
        emitSnapshot({
          turns: [
            ...snapshot.turns.slice(-99),
            { role: 'assistant', text, playedText: text, timestamp: Date.now() }
          ]
        })
      }
      activeMobileCall.activeResponseText = ''
    },
    onResponseCanceled: (responseId) => {
      if (!activeMobileCall || activeMobileCall.callId !== callId) {
        return
      }
      const frozen = tracker.cancelResponse(responseId, audio.playedSamples())
      audio.flush()
      const fullText = activeMobileCall.activeResponseText.trim()
      const heardText = frozen?.playedText.trim() ?? ''
      if (fullText || heardText) {
        emitSnapshot({
          turns: [
            ...snapshot.turns.slice(-99),
            {
              role: 'assistant',
              text: fullText || heardText,
              playedText: heardText,
              interrupted: true,
              timestamp: Date.now()
            }
          ]
        })
      }
      activeMobileCall.activeResponseText = ''
    },
    onToolCall: (call) => {
      if (!activeMobileCall || activeMobileCall.callId !== callId) {
        return
      }
      const wsClient = getWsClient()
      void butlerVoiceToolExecute
        .run(rpcClient, {
          callId,
          voiceSessionId: wsClient.sessionId,
          toolCallId: call.callId,
          name: call.name,
          argumentsJson: call.arguments,
          target
        })
        .then((raw) => {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.executeTool returns ButlerVoiceToolExecuteResult.
          const result = raw as ButlerVoiceToolExecuteResult
          const nextCards = result.companionCard
            ? [
                result.companionCard,
                ...snapshot.companionCards.filter((c) => c.id !== result.companionCard!.id)
              ].slice(0, 12)
            : snapshot.companionCards
          emitSnapshot({
            toolRecords: [...snapshot.toolRecords, result.record],
            companionCards: nextCards
          })
          wsClient.sendToolResult(call.callId, result.output)
          if (result.shouldEndCall) {
            setTimeout(() => {
              if (activeMobileCall?.callId === callId) {
                void hangUpMobileButlerVoiceCall()
              }
            }, 2_200)
          }
        })
        .catch((error: unknown) => {
          wsClient.sendToolResult(call.callId, JSON.stringify({ error: errorMessage(error) }))
        })
    },
    onError: (err) => {
      if (err.fatal) {
        emitSnapshot({ phase: 'error', errorMessage: err.message })
      }
    },
    onClosed: () => {
      if (activeMobileCall && activeMobileCall.callId === callId && !activeMobileCall.finishing) {
        void hangUpMobileButlerVoiceCall()
      }
    }
  }
}

export async function startMobileButlerVoiceCall(
  rpcClient: RpcClient,
  target: ButlerVoiceSessionTarget
): Promise<void> {
  if (activeMobileCall) {
    await hangUpMobileButlerVoiceCall()
  }

  const callId = createCallId()
  const startedAt = Date.now()
  emitSnapshot({
    ...INITIAL_SNAPSHOT,
    callId,
    phase: 'connecting',
    target,
    startedAt
  })

  const audio = createMobileVoiceAudioBridge()
  const tracker = new PlaybackPositionTracker(VOICE_OUTPUT_SAMPLE_RATE)

  try {
    const [authRaw, briefRaw] = await Promise.all([
      butlerVoiceAuthRead.run(rpcClient, undefined),
      butlerVoiceBriefRead.run(rpcClient, { target })
    ])
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.getClientSessionAuth returns ButlerVoiceClientSessionAuth.
    const auth = authRaw as ButlerVoiceClientSessionAuth
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.buildSessionBrief returns ButlerVoiceSessionBrief.
    const brief = briefRaw as ButlerVoiceSessionBrief

    let wsClient: ButlerVoiceWsClient
    const speechGate = new IdleSpeechGate({
      onSpeak: (announcement) => {
        wsClient?.say(announcement.text)
      },
      onPendingChange: (pendingSpeechCount) => {
        emitSnapshot({ pendingSpeechCount })
      }
    })

    wsClient = new ButlerVoiceWsClient(
      createMobileVoiceWsHandlers({
        callId,
        rpcClient,
        target,
        audio,
        tracker,
        speechGate,
        getWsClient: () => wsClient
      })
    )

    const { sessionId } = await wsClient.connect({
      gatewayUrl: auth.gatewayUrl,
      apiKey: auth.apiKey,
      model: VOICE_DIALOGUE_MODEL_ID,
      instructions: brief.systemPrompt,
      context: brief.openingContext,
      greeting: brief.greeting,
      tools: BUTLER_VOICE_TOOLS,
      options: { voice: auth.voice }
    })

    await audio.start((pcm) => {
      wsClient.sendAudio(pcm)
    })

    const unsubscribeEvents = rpcClient.subscribe(
      'butlerVoice.eventsSubscribe',
      { callId },
      (raw) => {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: butlerVoice.eventsSubscribe stream emits ButlerVoiceRuntimeEvent envelopes.
        const event = raw as ButlerVoiceRuntimeEvent
        if (event.type === 'companion-card') {
          emitSnapshot({
            companionCards: [
              event.card,
              ...snapshot.companionCards.filter((c) => c.id !== event.card.id)
            ].slice(0, 12)
          })
        } else if (event.type === 'research-completed') {
          emitSnapshot({
            companionCards: [
              event.card,
              ...snapshot.companionCards.filter((c) => c.id !== event.card.id)
            ].slice(0, 12)
          })
          speechGate.enqueue(event.jobId, event.summaryForSpeech)
        }
      }
    )

    activeMobileCall = {
      callId,
      rpcClient,
      target,
      startedAt,
      wsClient,
      audio,
      tracker,
      speechGate,
      unsubscribeEvents,
      activeResponseText: '',
      finishing: false
    }

    await butlerVoiceCallRegister
      .run(rpcClient, { callId, voiceSessionId: sessionId, target })
      .catch(() => undefined)

    speechGate.setSessionState(wsClient.state)
    emitSnapshot({ phase: 'listening' })
  } catch (error) {
    audio.stop()
    emitSnapshot({
      phase: 'error',
      errorMessage: errorMessage(error)
    })
  }
}

export async function hangUpMobileButlerVoiceCall(): Promise<void> {
  const active = activeMobileCall
  if (!active || active.finishing) {
    emitSnapshot(INITIAL_SNAPSHOT)
    return
  }
  active.finishing = true
  activeMobileCall = null
  emitSnapshot({ phase: 'ending' })

  active.speechGate.dispose()
  active.unsubscribeEvents?.()
  active.audio.stop()
  await active.wsClient.close().catch(() => undefined)

  try {
    const raw = await butlerVoiceCallFinish.run(active.rpcClient, {
      callId: active.callId,
      startedAt: active.startedAt,
      endedAt: Date.now(),
      target: active.target,
      turns: snapshot.turns,
      toolRecords: snapshot.toolRecords
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.finishCall returns ButlerVoiceCallSummaryResult.
    const lastSummary = raw as ButlerVoiceCallSummaryResult
    emitSnapshot({
      ...INITIAL_SNAPSHOT,
      lastSummary
    })
  } catch (error) {
    emitSnapshot({
      ...INITIAL_SNAPSHOT,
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
  emitSnapshot({ muted: nextMuted })
}

export function interruptMobileButlerVoice(): void {
  if (!activeMobileCall) {
    return
  }
  activeMobileCall.wsClient.interrupt()
  activeMobileCall.audio.flush()
}

export function toggleMobileButlerVoiceExpanded(): void {
  emitSnapshot({ expanded: !snapshot.expanded })
}

export function dismissMobileButlerVoiceError(): void {
  emitSnapshot(snapshot.phase === 'error' ? INITIAL_SNAPSHOT : { errorMessage: null })
}
