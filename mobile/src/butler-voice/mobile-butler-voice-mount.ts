import { errorMessage } from '../../../src/shared/errors/error-message'
import { OrcaVoiceCall } from '../../modules/orca-voice-call/src'
import {
  BUTLER_VOICE_TOOLS,
  ButlerVoiceWsClient,
  CallHangupController,
  IdleSpeechGate,
  PlaybackPositionTracker,
  VOICE_DIALOGUE_MODEL_ID,
  VOICE_OUTPUT_SAMPLE_RATE,
  type ButlerVoiceClientSessionAuth,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceSessionBrief,
  type ButlerVoiceSessionTarget
} from '../../../src/packages/butler-voice/src'
import {
  butlerVoiceAuthRead,
  butlerVoiceBriefRead,
  butlerVoiceCallRegister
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
  getActiveCall: () => ActiveMobileCall | null
  setActiveCall: (call: ActiveMobileCall) => void
  hangUp: () => Promise<void>
}): Promise<void> {
  const { callId, startedAt, rpcClient, target, overrideGreeting, resumeSessionId } = params
  const audio = createMobileVoiceAudioBridge()
  const tracker = new PlaybackPositionTracker(VOICE_OUTPUT_SAMPLE_RATE)

  try {
    const authRaw = await butlerVoiceAuthRead.run(rpcClient, undefined)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.getClientSessionAuth returns ButlerVoiceClientSessionAuth.
    const auth = authRaw as ButlerVoiceClientSessionAuth
    const briefRaw = resumeSessionId ? null : await butlerVoiceBriefRead.run(rpcClient, { target })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.buildSessionBrief returns ButlerVoiceSessionBrief.
    const brief = briefRaw as ButlerVoiceSessionBrief | null

    let wsClient: ButlerVoiceWsClient
    const speechGate = new IdleSpeechGate({
      onSpeak: (announcement) => {
        wsClient?.say(announcement.text)
      },
      onPendingChange: (pendingSpeechCount) => {
        emitMobileVoiceSnapshot({ pendingSpeechCount })
      }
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
      createMobileVoiceWsHandlers({
        callId,
        rpcClient,
        target,
        audio,
        tracker,
        speechGate,
        hangupController,
        getActiveCall: params.getActiveCall,
        getWsClient: () => wsClient,
        getTurns: () => getMobileVoiceSnapshot().turns,
        getToolRecords: () => getMobileVoiceSnapshot().toolRecords,
        getCards: () => getMobileVoiceSnapshot().companionCards,
        patchSnapshot: emitMobileVoiceSnapshot,
        hangUp: params.hangUp
      })
    )

    const sessionId = resumeSessionId
      ? (
          await wsClient.resume({
            gatewayUrl: auth.gatewayUrl,
            apiKey: auth.apiKey,
            sessionId: resumeSessionId
          })
        ).sessionId
      : (
          await wsClient.connect({
            gatewayUrl: auth.gatewayUrl,
            apiKey: auth.apiKey,
            model: VOICE_DIALOGUE_MODEL_ID,
            instructions: brief!.systemPrompt,
            context: brief!.openingContext,
            greeting: overrideGreeting ?? brief!.greeting,
            tools: BUTLER_VOICE_TOOLS,
            options: { voice: auth.voice }
          })
        ).sessionId

    OrcaVoiceCall?.setCallAudioActive(true)
    await audio.start((pcm) => {
      wsClient.sendAudio(pcm)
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
          speechGate.enqueue(event.jobId, event.summaryForSpeech)
        }
      }
    )

    params.setActiveCall({
      callId,
      rpcClient,
      target,
      startedAt,
      wsClient,
      audio,
      tracker,
      speechGate,
      hangupController,
      unsubscribeEvents,
      activeResponseText: '',
      finishing: false
    })

    await butlerVoiceCallRegister
      .run(rpcClient, { callId, voiceSessionId: sessionId, target })
      .catch(() => undefined)

    speechGate.setSessionState(wsClient.state)
    hangupController.start()
    emitMobileVoiceSnapshot({ phase: 'listening', antiSpeakerphonePaused: false })
  } catch (error) {
    OrcaVoiceCall?.setCallAudioActive(false)
    audio.stop()
    emitMobileVoiceSnapshot({ phase: 'error', errorMessage: errorMessage(error) })
  }
}
