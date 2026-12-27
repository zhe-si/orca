import { create } from 'zustand'
import { toast } from 'sonner'
import { errorMessage } from '#shared/errors/error-message'
import { createNonSecureContextUuid } from '#shared/identifiers/non-secure-context-uuid'
import type { RuntimeClientTarget } from '#shared/remote-runtime/host-catalog/runtime-client-target'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { translate } from '@/i18n/i18n'
import {
  BrowserVoiceAudioPipeline,
  BUTLER_VOICE_TOOLS,
  ButlerVoiceWsClient,
  IdleSpeechGate,
  PlaybackPositionTracker,
  VOICE_DIALOGUE_MODEL_ID,
  VOICE_OUTPUT_SAMPLE_RATE,
  type ButlerVoiceCallPhase,
  type ButlerVoiceCallSummaryResult,
  type ButlerVoiceClientSessionAuth,
  type ButlerVoiceCompanionCard,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceSessionBrief,
  type ButlerVoiceSessionTarget,
  type ButlerVoiceToolExecutionRecord,
  type ButlerVoiceTranscriptTurn
} from '../../../packages/butler-voice/src'
import { createDesktopVoiceWsHandlers } from './butler-voice-ws-handlers'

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
  lastSummary: null,
  errorMessage: null
}

export const useButlerVoiceCallStore = create<ButlerVoiceCallStoreState>(() => INITIAL_STATE)

type LiveCallRuntime = {
  callId: string
  runtimeTarget: RuntimeClientTarget
  target: ButlerVoiceSessionTarget
  startedAt: number
  client: ButlerVoiceWsClient
  audio: BrowserVoiceAudioPipeline
  tracker: PlaybackPositionTracker
  speechGate: IdleSpeechGate
  unsubscribeEvents: (() => void) | null
  activeResponseId: string | null
  activeResponseText: string
  pendingEndAfterDrain: boolean
  finishing: boolean
}

let liveCall: LiveCallRuntime | null = null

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
    translate(
      'butlerVoice.toast.summaryArchivedFallback',
      'Voice summary archived locally; could not deliver to main session.'
    )
  )
}

async function subscribeRuntimeVoiceEvents(
  runtimeTarget: RuntimeClientTarget,
  callId: string,
  onEvent: (event: ButlerVoiceRuntimeEvent) => void
): Promise<(() => void) | null> {
  if (runtimeTarget.kind !== 'local' || typeof window.api?.runtime?.subscribe !== 'function') {
    return null
  }
  try {
    const handle = await window.api.runtime.subscribe(
      { method: 'butlerVoice.eventsSubscribe', params: { callId } },
      (response) => {
        if (
          response.ok &&
          response.result &&
          typeof response.result === 'object' &&
          'type' in response.result
        ) {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: butlerVoice.eventsSubscribe stream emits validated ButlerVoiceRuntimeEvent envelopes.
          onEvent(response.result as ButlerVoiceRuntimeEvent)
        }
      }
    )
    return () => handle.unsubscribe()
  } catch {
    return null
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

  const audio = new BrowserVoiceAudioPipeline()
  const tracker = new PlaybackPositionTracker(VOICE_OUTPUT_SAMPLE_RATE)

  try {
    // Open AudioContext + microphone inside the user click gesture before async network waits.
    await audio.start({
      onMicChunk: (pcm) => {
        liveCall?.client.sendAudio(pcm)
      },
      onPlayedSamples: () => undefined,
      onDrained: () => {
        if (!liveCall || liveCall.callId !== callId) {
          return
        }
        liveCall.tracker.onDrained()
        if (liveCall.pendingEndAfterDrain) {
          liveCall.pendingEndAfterDrain = false
          void hangUpButlerVoiceCall()
        }
      }
    })

    const [auth, brief] = await Promise.all([
      callRuntimeRpc<ButlerVoiceClientSessionAuth>(
        runtimeTarget,
        'butlerVoice.getClientSessionAuth'
      ),
      callRuntimeRpc<ButlerVoiceSessionBrief>(runtimeTarget, 'butlerVoice.buildSessionBrief', {
        target
      })
    ])

    let wsClient: ButlerVoiceWsClient
    const speechGate = new IdleSpeechGate({
      onSpeak: (announcement) => {
        wsClient?.say(announcement.text)
      },
      onPendingChange: (pendingSpeechCount) => {
        useButlerVoiceCallStore.setState({ pendingSpeechCount })
      }
    })

    wsClient = new ButlerVoiceWsClient(
      createDesktopVoiceWsHandlers({
        callId,
        runtimeTarget,
        target,
        audio,
        tracker,
        speechGate,
        getLiveCall: () => liveCall,
        getWsClient: () => wsClient,
        setPhase: (phase) => useButlerVoiceCallStore.setState({ phase }),
        setError: (message) =>
          useButlerVoiceCallStore.setState({ phase: 'error', errorMessage: message }),
        setUserSubtitle: (userSubtitle) => useButlerVoiceCallStore.setState({ userSubtitle }),
        setAssistantSubtitle: (assistantSubtitle) =>
          useButlerVoiceCallStore.setState({ assistantSubtitle }),
        appendTurn,
        appendToolRecord: (record) =>
          useButlerVoiceCallStore.setState((state) => ({
            toolRecords: [...state.toolRecords, record]
          })),
        appendCard,
        hangUp: hangUpButlerVoiceCall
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

    const unsubscribeEvents = await subscribeRuntimeVoiceEvents(runtimeTarget, callId, (event) => {
      if (event.type === 'companion-card') {
        appendCard(event.card)
      } else if (event.type === 'research-completed') {
        appendCard(event.card)
        speechGate.enqueue(event.jobId, event.summaryForSpeech)
      }
    })

    liveCall = {
      callId,
      runtimeTarget,
      target,
      startedAt,
      client: wsClient,
      audio,
      tracker,
      speechGate,
      unsubscribeEvents,
      activeResponseId: null,
      activeResponseText: '',
      pendingEndAfterDrain: false,
      finishing: false
    }

    await callRuntimeRpc(runtimeTarget, 'butlerVoice.registerCall', {
      callId,
      voiceSessionId: sessionId,
      target
    }).catch(() => undefined)

    speechGate.setSessionState(wsClient.state)
    useButlerVoiceCallStore.setState({ phase: 'listening' })
  } catch (error) {
    await audio.stop().catch(() => undefined)
    const message = errorMessage(error)
    useButlerVoiceCallStore.setState({
      phase: 'error',
      errorMessage: message
    })
    toast.error(message)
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
    useButlerVoiceCallStore.setState({
      ...INITIAL_STATE,
      lastSummary: summary
    })
    notifySummaryOutcome(summary)
  } catch (error) {
    const message = errorMessage(error)
    useButlerVoiceCallStore.setState({
      ...INITIAL_STATE,
      errorMessage: message
    })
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
  liveCall.client.interrupt()
  liveCall.audio.cancelResponse()
}

export function toggleButlerVoiceDrawer(): void {
  useButlerVoiceCallStore.setState((state) => ({ drawerExpanded: !state.drawerExpanded }))
}

export function dismissButlerVoiceError(): void {
  useButlerVoiceCallStore.setState((state) =>
    state.phase === 'error' ? { ...INITIAL_STATE } : { errorMessage: null }
  )
}
