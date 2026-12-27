import { errorMessage } from '../../../src/shared/errors/error-message'
import { OrcaVoiceCall } from '../../modules/orca-voice-call/src'
import {
  BUTLER_VOICE_TOOLS,
  ButlerVoiceWsClient,
  CallHangupController,
  IdleSpeechGate,
  normalizeOpeningContextPairs,
  PlaybackPositionTracker,
  VOICE_DIALOGUE_MODEL_ID,
  VOICE_OUTPUT_SAMPLE_RATE,
  type ButlerVoiceClientSessionAuth,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceSessionBrief,
  type ButlerVoiceSessionTarget,
  type ButlerVoiceTranscriptTurn
} from '../../../src/packages/butler-voice/src'
import {
  butlerVoiceAuthRead,
  butlerVoiceBriefRead,
  butlerVoiceCallRegister,
  runButlerVoiceOp
} from './mobile-butler-voice-operations'
import { emitMobileVoiceSnapshot, getMobileVoiceSnapshot } from './mobile-butler-voice-store'
import {
  createMobileVoiceWsHandlers,
  type MobileRpcClientLike
} from './mobile-butler-voice-ws-handlers'
import {
  createMobileVoiceAudioBridge,
  type MobileVoiceAudioBridge
} from './mobile-voice-audio-bridge'
import { ensureAndroidVoiceCallPermissions } from './mobile-voice-permissions'

export type ActiveMobileCall = {
  callId: string
  rpcClient: MobileRpcClientLike
  target: ButlerVoiceSessionTarget
  startedAt: number
  wsClient: ButlerVoiceWsClient
  audio: MobileVoiceAudioBridge
  tracker: PlaybackPositionTracker
  speechGate: IdleSpeechGate
  hangupController: CallHangupController
  unsubscribeEvents: (() => void) | null
  activeResponseText: string
  finishing: boolean
}

export async function mountMobileVoiceSession(params: {
  callId: string
  startedAt: number
  rpcClient: MobileRpcClientLike
  target: ButlerVoiceSessionTarget
  overrideGreeting?: string
  resumeSessionId?: string
  fallbackTurns?: readonly ButlerVoiceTranscriptTurn[]
  getActiveCall: () => ActiveMobileCall | null
  setActiveCall: (call: ActiveMobileCall) => void
  hangUp: () => Promise<void>
}): Promise<void> {
  const { callId, startedAt, rpcClient, target, overrideGreeting, resumeSessionId } = params
  const audio = createMobileVoiceAudioBridge()
  const tracker = new PlaybackPositionTracker(VOICE_OUTPUT_SAMPLE_RATE)
  let wsClient: ButlerVoiceWsClient | null = null
  let speechGate: IdleSpeechGate | null = null
  let hangupController: CallHangupController | null = null

  try {
    await ensureAndroidVoiceCallPermissions()
    const authRaw = await runButlerVoiceOp(butlerVoiceAuthRead, rpcClient, undefined)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.getClientSessionAuth returns ButlerVoiceClientSessionAuth.
    const auth = authRaw as ButlerVoiceClientSessionAuth

    const gate = new IdleSpeechGate({
      onSpeak: (announcement) => {
        wsClient?.say(announcement.text)
      },
      onPendingChange: (pendingSpeechCount) => {
        emitMobileVoiceSnapshot({ pendingSpeechCount })
      }
    })
    speechGate = gate
    const hangup = new CallHangupController({
      onSilenceCheck: (prompt) => {
        wsClient?.say(prompt)
      },
      onHangup: () => {
        void params.hangUp()
      }
    })
    hangupController = hangup

    const client = new ButlerVoiceWsClient(
      createMobileVoiceWsHandlers({
        callId,
        rpcClient,
        target,
        audio,
        tracker,
        speechGate: gate,
        hangupController: hangup,
        getActiveCall: params.getActiveCall,
        getWsClient: () => client,
        getTurns: () => getMobileVoiceSnapshot().turns,
        getToolRecords: () => getMobileVoiceSnapshot().toolRecords,
        getCards: () => getMobileVoiceSnapshot().companionCards,
        patchSnapshot: emitMobileVoiceSnapshot,
        hangUp: params.hangUp
      })
    )
    wsClient = client

    const connectFresh = async (
      handoffTurns?: readonly ButlerVoiceTranscriptTurn[]
    ): Promise<string> => {
      const briefRaw = await runButlerVoiceOp(butlerVoiceBriefRead, rpcClient, { target })
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.buildSessionBrief returns ButlerVoiceSessionBrief.
      const brief = briefRaw as ButlerVoiceSessionBrief
      const carriedContext =
        handoffTurns && handoffTurns.length > 0
          ? normalizeOpeningContextPairs(
              handoffTurns.map((turn) => ({
                role: turn.role,
                text: turn.role === 'assistant' && turn.playedText ? turn.playedText : turn.text
              }))
            )
          : brief.openingContext
      const connected = await client.connect({
        gatewayUrl: auth.gatewayUrl,
        apiKey: auth.apiKey,
        model: VOICE_DIALOGUE_MODEL_ID,
        instructions: brief.systemPrompt,
        context: carriedContext.length > 0 ? carriedContext : brief.openingContext,
        greeting:
          overrideGreeting ??
          (handoffTurns && handoffTurns.length > 0
            ? '老板，手机这边接上刚才的通话了，咱们接着聊。'
            : brief.greeting),
        tools: BUTLER_VOICE_TOOLS,
        options: { voice: auth.voice }
      })
      return connected.sessionId
    }

    let sessionId: string
    if (resumeSessionId) {
      try {
        sessionId = (
          await client.resume({
            gatewayUrl: auth.gatewayUrl,
            apiKey: auth.apiKey,
            sessionId: resumeSessionId
          })
        ).sessionId
      } catch {
        // Graceful fallback when 30s gateway resume window expired or restarted.
        sessionId = await connectFresh(params.fallbackTurns)
      }
    } else {
      sessionId = await connectFresh()
    }

    OrcaVoiceCall?.setCallAudioActive(true)
    await audio.start((pcm) => {
      client.sendAudio(pcm)
    })

    const unsubscribeEvents = rpcClient.subscribe(
      'butlerVoice.eventsSubscribe',
      { callId },
      (raw) => {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: butlerVoice.eventsSubscribe stream emits ButlerVoiceRuntimeEvent envelopes.
        const event = raw as ButlerVoiceRuntimeEvent
        const cards = getMobileVoiceSnapshot().companionCards
        if (event.type === 'companion-card') {
          emitMobileVoiceSnapshot({
            companionCards: [event.card, ...cards.filter((c) => c.id !== event.card.id)].slice(
              0,
              12
            )
          })
        } else if (event.type === 'research-completed') {
          emitMobileVoiceSnapshot({
            companionCards: [event.card, ...cards.filter((c) => c.id !== event.card.id)].slice(
              0,
              12
            )
          })
          gate.enqueue(event.jobId, event.summaryForSpeech)
        }
      }
    )

    params.setActiveCall({
      callId,
      rpcClient,
      target,
      startedAt,
      wsClient: client,
      audio,
      tracker,
      speechGate: gate,
      hangupController: hangup,
      unsubscribeEvents,
      activeResponseText: '',
      finishing: false
    })

    await runButlerVoiceOp(butlerVoiceCallRegister, rpcClient, {
      callId,
      voiceSessionId: sessionId,
      target
    }).catch(() => undefined)

    gate.setSessionState(client.state)
    hangup.start()
    emitMobileVoiceSnapshot({ phase: 'listening', antiSpeakerphonePaused: false })
  } catch (error) {
    // Always close any already-opened WebSocket session if audio capture or registration fails.
    hangupController?.dispose()
    speechGate?.dispose()
    if (wsClient) {
      await wsClient.close().catch(() => undefined)
    }
    OrcaVoiceCall?.endCall(callId)
    OrcaVoiceCall?.setCallAudioActive(false)
    audio.stop()
    emitMobileVoiceSnapshot({ phase: 'error', errorMessage: errorMessage(error) })
  }
}
