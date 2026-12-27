import type { RuntimeClientTarget } from '#shared/remote-runtime/host-catalog/runtime-client-target'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import {
  BrowserVoiceAudioPipeline,
  BUTLER_VOICE_TOOLS,
  ButlerVoiceWsClient,
  CallHangupController,
  IdleSpeechGate,
  normalizeOpeningContextPairs,
  PlaybackPositionTracker,
  VOICE_DIALOGUE_MODEL_ID,
  VOICE_OUTPUT_SAMPLE_RATE,
  type ButlerVoiceCallPhase,
  type ButlerVoiceClientSessionAuth,
  type ButlerVoiceCompanionCard,
  type ButlerVoiceHandoffPayload,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceSessionBrief,
  type ButlerVoiceSessionTarget,
  type ButlerVoiceToolExecutionRecord,
  type ButlerVoiceTranscriptTurn
} from '../../../packages/butler-voice/src'
import { createDesktopVoiceWsHandlers } from './butler-voice-ws-handlers'

export type DesktopLiveCallRuntime = {
  callId: string
  runtimeTarget: RuntimeClientTarget
  target: ButlerVoiceSessionTarget
  startedAt: number
  client: ButlerVoiceWsClient
  audio: BrowserVoiceAudioPipeline
  tracker: PlaybackPositionTracker
  speechGate: IdleSpeechGate
  hangupController: CallHangupController
  unsubscribeEvents: (() => void) | null
  activeResponseId: string | null
  activeResponseText: string
  pendingEndAfterDrain: boolean
  finishing: boolean
}

export async function subscribeDesktopVoiceEvents(
  runtimeTarget: RuntimeClientTarget,
  params: { callId?: string; role?: 'mobile' | 'desktop' | 'call' },
  onEvent: (event: ButlerVoiceRuntimeEvent) => void
): Promise<(() => void) | null> {
  if (runtimeTarget.kind !== 'local' || typeof window.api?.runtime?.subscribe !== 'function') {
    return null
  }
  try {
    const handle = await window.api.runtime.subscribe(
      { method: 'butlerVoice.eventsSubscribe', params },
      (response) => {
        if (
          response.ok &&
          response.result &&
          typeof response.result === 'object' &&
          'type' in response.result
        ) {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: butlerVoice.eventsSubscribe emits validated ButlerVoiceRuntimeEvent envelopes.
          onEvent(response.result as ButlerVoiceRuntimeEvent)
        }
      }
    )
    return () => handle.unsubscribe()
  } catch {
    return null
  }
}

export async function connectDesktopVoiceSession(params: {
  callId: string
  startedAt: number
  runtimeTarget: RuntimeClientTarget
  target: ButlerVoiceSessionTarget
  resumeSessionId?: string
  fallbackTurns?: readonly ButlerVoiceTranscriptTurn[]
  getLiveCall: () => DesktopLiveCallRuntime | null
  setLiveCall: (next: DesktopLiveCallRuntime) => void
  setPhase: (phase: ButlerVoiceCallPhase) => void
  setError: (message: string) => void
  setUserSubtitle: (text: string) => void
  setAssistantSubtitle: (text: string) => void
  setPendingSpeechCount: (count: number) => void
  setPendingHandoff: (handoff: ButlerVoiceHandoffPayload | null) => void
  clearMatchingHandoff: (handoffId: string) => void
  appendTurn: (turn: ButlerVoiceTranscriptTurn) => void
  appendToolRecord: (record: ButlerVoiceToolExecutionRecord) => void
  appendCard: (card: ButlerVoiceCompanionCard) => void
  hangUp: () => Promise<void>
}): Promise<void> {
  const { callId, startedAt, runtimeTarget, target, resumeSessionId } = params
  const audio = new BrowserVoiceAudioPipeline()
  const tracker = new PlaybackPositionTracker(VOICE_OUTPUT_SAMPLE_RATE)

  try {
    await audio.start({
      onMicChunk: (pcm) => {
        params.getLiveCall()?.client.sendAudio(pcm)
      },
      onPlayedSamples: () => undefined,
      onDrained: () => {
        const current = params.getLiveCall()
        if (!current || current.callId !== callId) {
          return
        }
        current.tracker.onDrained()
        current.hangupController.onAudioDrained()
      }
    })

    const auth = await callRuntimeRpc<ButlerVoiceClientSessionAuth>(
      runtimeTarget,
      'butlerVoice.getClientSessionAuth'
    )

    let wsClient: ButlerVoiceWsClient
    const speechGate = new IdleSpeechGate({
      onSpeak: (announcement) => {
        wsClient?.say(announcement.text)
      },
      onPendingChange: params.setPendingSpeechCount
    })
    const hangupController = new CallHangupController({
      onSilenceCheck: (prompt) => {
        wsClient?.say(prompt)
      },
      onHangup: () => {
        void params.hangUp()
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
        hangupController,
        getLiveCall: params.getLiveCall,
        getWsClient: () => wsClient,
        setPhase: params.setPhase,
        setError: params.setError,
        setUserSubtitle: params.setUserSubtitle,
        setAssistantSubtitle: params.setAssistantSubtitle,
        appendTurn: params.appendTurn,
        appendToolRecord: params.appendToolRecord,
        appendCard: params.appendCard,
        hangUp: params.hangUp
      })
    )

    const connectFresh = async (
      handoffTurns?: readonly ButlerVoiceTranscriptTurn[]
    ): Promise<string> => {
      const brief = await callRuntimeRpc<ButlerVoiceSessionBrief>(
        runtimeTarget,
        'butlerVoice.buildSessionBrief',
        { target }
      )
      const carriedContext =
        handoffTurns && handoffTurns.length > 0
          ? normalizeOpeningContextPairs(
              handoffTurns.map((turn) => ({
                role: turn.role,
                text: turn.role === 'assistant' && turn.playedText ? turn.playedText : turn.text
              }))
            )
          : brief.openingContext
      const connected = await wsClient.connect({
        gatewayUrl: auth.gatewayUrl,
        apiKey: auth.apiKey,
        model: VOICE_DIALOGUE_MODEL_ID,
        instructions: brief.systemPrompt,
        context: carriedContext.length > 0 ? carriedContext : brief.openingContext,
        greeting:
          handoffTurns && handoffTurns.length > 0
            ? '老板，电脑这边已经接上刚才的通话了，咱们继续。'
            : brief.greeting,
        tools: BUTLER_VOICE_TOOLS,
        options: { voice: auth.voice }
      })
      return connected.sessionId
    }

    let sessionId: string
    if (resumeSessionId) {
      try {
        sessionId = (
          await wsClient.resume({
            gatewayUrl: auth.gatewayUrl,
            apiKey: auth.apiKey,
            sessionId: resumeSessionId
          })
        ).sessionId
      } catch {
        // Graceful handoff fallback when 30s resume window expired or gateway restarted.
        sessionId = await connectFresh(params.fallbackTurns)
      }
    } else {
      sessionId = await connectFresh()
    }

    const unsubscribeEvents = await subscribeDesktopVoiceEvents(
      runtimeTarget,
      { callId },
      (event) => {
        if (event.type === 'companion-card') {
          params.appendCard(event.card)
        } else if (event.type === 'research-completed') {
          params.appendCard(event.card)
          speechGate.enqueue(event.jobId, event.summaryForSpeech)
        } else if (
          event.type === 'handoff-offered' &&
          event.handoff.direction === 'mobile-to-desktop'
        ) {
          params.setPendingHandoff(event.handoff)
        } else if (event.type === 'handoff-claimed') {
          params.clearMatchingHandoff(event.handoffId)
        }
      }
    )

    params.setLiveCall({
      callId,
      runtimeTarget,
      target,
      startedAt,
      client: wsClient,
      audio,
      tracker,
      speechGate,
      hangupController,
      unsubscribeEvents,
      activeResponseId: null,
      activeResponseText: '',
      pendingEndAfterDrain: false,
      finishing: false
    })

    await callRuntimeRpc(runtimeTarget, 'butlerVoice.registerCall', {
      callId,
      voiceSessionId: sessionId,
      target
    }).catch(() => undefined)

    speechGate.setSessionState(wsClient.state)
    hangupController.start()
    params.setPhase('listening')
  } catch (error) {
    await audio.stop().catch(() => undefined)
    throw error
  }
}
