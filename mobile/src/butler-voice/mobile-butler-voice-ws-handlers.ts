import { errorMessage } from '../../../src/shared/errors/error-message'
import type {
  ButlerVoiceClientHandlers,
  ButlerVoiceCompanionCard,
  ButlerVoiceSessionTarget,
  ButlerVoiceToolExecuteResult,
  ButlerVoiceToolExecutionRecord,
  ButlerVoiceTranscriptTurn,
  ButlerVoiceWsClient,
  CallHangupController,
  IdleSpeechGate,
  PlaybackPositionTracker
} from '../../../src/packages/butler-voice/src'
import type { RpcClient } from '../transport/rpc/rpc-client-contract'
import type { MobileVoiceAudioBridge } from './mobile-voice-audio-bridge'
import { butlerVoiceToolExecute, runButlerVoiceOp } from './mobile-butler-voice-operations'

export type MobileRpcClientLike = Pick<RpcClient, 'sendRequest' | 'subscribe'> &
  Partial<Pick<RpcClient, 'onStateChange' | 'getState' | 'notifyForeground'>>

export type MobileLiveCallRef = {
  callId: string
  activeResponseText: string
  finishing: boolean
}

export function createMobileVoiceWsHandlers(deps: {
  callId: string
  rpcClient: MobileRpcClientLike
  target: ButlerVoiceSessionTarget
  audio: MobileVoiceAudioBridge
  tracker: PlaybackPositionTracker
  speechGate: IdleSpeechGate
  hangupController: CallHangupController
  getActiveCall: () => MobileLiveCallRef | null
  getWsClient: () => ButlerVoiceWsClient
  getTurns: () => ButlerVoiceTranscriptTurn[]
  getToolRecords: () => ButlerVoiceToolExecutionRecord[]
  getCards: () => ButlerVoiceCompanionCard[]
  patchSnapshot: (patch: {
    phase?: 'listening' | 'speaking' | 'tool_pending' | 'error'
    subtitle?: string
    turns?: ButlerVoiceTranscriptTurn[]
    toolRecords?: ButlerVoiceToolExecutionRecord[]
    companionCards?: ButlerVoiceCompanionCard[]
    errorMessage?: string | null
  }) => void
  hangUp: () => Promise<void>
}): ButlerVoiceClientHandlers {
  const isCurrent = (): MobileLiveCallRef | null => {
    const active = deps.getActiveCall()
    return active && active.callId === deps.callId ? active : null
  }

  return {
    onStateChange: (state) => {
      if (!isCurrent()) {
        return
      }
      deps.speechGate.setSessionState(state)
      if (state === 'listening' || state === 'speaking' || state === 'tool_pending') {
        deps.patchSnapshot({ phase: state })
      }
    },
    onTranscriptStarted: () => {
      deps.speechGate.noteUserSpeechStarted()
      deps.hangupController.noteUserActivity()
    },
    onTranscriptDelta: (_id, text) => {
      deps.speechGate.noteUserSpeechDelta()
      deps.hangupController.noteUserActivity()
      deps.patchSnapshot({ subtitle: text })
    },
    onTranscriptCompleted: (_id, text) => {
      deps.speechGate.noteUserSpeechCompleted()
      const clean = text.trim()
      if (clean) {
        deps.patchSnapshot({
          subtitle: clean,
          turns: [
            ...deps.getTurns().slice(-99),
            { role: 'user', text: clean, timestamp: Date.now() }
          ]
        })
        deps.hangupController.checkUserUtterance(clean)
      }
    },
    onTranscriptFailed: () => {
      deps.speechGate.noteUserSpeechFailed()
    },
    onResponseCreated: (responseId) => {
      const active = isCurrent()
      if (!active) {
        return
      }
      deps.hangupController.noteAssistantActivity()
      active.activeResponseText = ''
      deps.tracker.beginResponse(responseId)
      deps.audio.flush()
    },
    onResponseTextDelta: (responseId, delta) => {
      const active = isCurrent()
      if (!active) {
        return
      }
      active.activeResponseText += delta
      deps.tracker.appendText(responseId, delta)
      deps.patchSnapshot({ subtitle: active.activeResponseText })
    },
    onResponseTextDone: (responseId, text) => {
      const active = isCurrent()
      if (!active) {
        return
      }
      active.activeResponseText = text
      deps.tracker.finishText(responseId, text)
      deps.patchSnapshot({ subtitle: text })
    },
    onResponseAudioStarted: (responseId) => {
      deps.tracker.moreAudio(responseId)
    },
    onResponseAudioDone: (responseId, samples) => {
      deps.tracker.finishAudio(responseId, samples)
    },
    onAudioChunk: (chunk) => {
      deps.audio.playChunk(chunk)
    },
    onResponseDone: (responseId) => {
      const active = isCurrent()
      if (!active) {
        return
      }
      deps.tracker.completeResponse(responseId)
      const text = active.activeResponseText.trim()
      if (text) {
        deps.patchSnapshot({
          turns: [
            ...deps.getTurns().slice(-99),
            { role: 'assistant', text, playedText: text, timestamp: Date.now() }
          ]
        })
      }
      active.activeResponseText = ''
      setTimeout(() => {
        if (isCurrent()) {
          deps.hangupController.onAudioDrained()
        }
      }, 350)
    },
    onResponseCanceled: (responseId) => {
      const active = isCurrent()
      if (!active || !responseId) {
        return
      }
      const frozen = deps.tracker.cancelResponse(responseId, deps.audio.playedSamples())
      deps.audio.flush()
      const fullText = active.activeResponseText.trim()
      const heardText = frozen?.playedText.trim() ?? ''
      if (fullText || heardText) {
        deps.patchSnapshot({
          turns: [
            ...deps.getTurns().slice(-99),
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
      active.activeResponseText = ''
    },
    onToolCall: (call) => {
      if (!isCurrent()) {
        return
      }
      const wsClient = deps.getWsClient()
      void runButlerVoiceOp(butlerVoiceToolExecute, deps.rpcClient, {
        callId: deps.callId,
        voiceSessionId: wsClient.sessionId,
        toolCallId: call.callId,
        name: call.name,
        argumentsJson: call.arguments,
        target: deps.target
      })
        .then((raw: unknown) => {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC butlerVoice.executeTool returns ButlerVoiceToolExecuteResult.
          const result = raw as ButlerVoiceToolExecuteResult
          const nextCards = result.companionCard
            ? [
                result.companionCard,
                ...deps.getCards().filter((c) => c.id !== result.companionCard!.id)
              ].slice(0, 12)
            : deps.getCards()
          deps.patchSnapshot({
            toolRecords: [...deps.getToolRecords(), result.record],
            companionCards: nextCards
          })
          wsClient.sendToolResult(call.callId, result.output)
          if (result.shouldEndCall) {
            deps.hangupController.requestEndAfterDrain({
              farewellAlreadyStarted: (isCurrent()?.activeResponseText.length ?? 0) > 0
            })
          }
        })
        .catch((error: unknown) => {
          wsClient.sendToolResult(call.callId, JSON.stringify({ error: errorMessage(error) }))
        })
    },
    onError: (err) => {
      if (err.fatal) {
        deps.patchSnapshot({ phase: 'error', errorMessage: err.message })
      }
    },
    onClosed: () => {
      const active = isCurrent()
      if (active && !active.finishing) {
        void deps.hangUp()
      }
    }
  }
}
