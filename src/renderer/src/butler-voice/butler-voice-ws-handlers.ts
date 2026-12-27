import { errorMessage } from '#shared/errors/error-message'
import type { RuntimeClientTarget } from '#shared/remote-runtime/host-catalog/runtime-client-target'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import type {
  BrowserVoiceAudioPipeline,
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
} from '../../../packages/butler-voice/src'

export type DesktopVoiceLiveState = {
  callId: string
  activeResponseId: string | null
  activeResponseText: string
  pendingEndAfterDrain: boolean
  finishing: boolean
}

export type DesktopVoiceWsHandlerDeps = {
  callId: string
  runtimeTarget: RuntimeClientTarget
  target: ButlerVoiceSessionTarget
  audio: BrowserVoiceAudioPipeline
  tracker: PlaybackPositionTracker
  speechGate: IdleSpeechGate
  hangupController: CallHangupController
  getLiveCall: () => DesktopVoiceLiveState | null
  getWsClient: () => ButlerVoiceWsClient
  setPhase: (phase: 'listening' | 'speaking' | 'tool_pending' | 'error') => void
  setError: (message: string) => void
  setUserSubtitle: (text: string) => void
  setAssistantSubtitle: (text: string) => void
  appendTurn: (turn: ButlerVoiceTranscriptTurn) => void
  appendToolRecord: (record: ButlerVoiceToolExecutionRecord) => void
  appendCard: (card: ButlerVoiceCompanionCard) => void
  hangUp: () => Promise<void>
}

export function createDesktopVoiceWsHandlers(
  deps: DesktopVoiceWsHandlerDeps
): ButlerVoiceClientHandlers {
  const isCurrent = (): DesktopVoiceLiveState | null => {
    const active = deps.getLiveCall()
    return active && active.callId === deps.callId ? active : null
  }

  return {
    onStateChange: (state) => {
      if (!isCurrent()) {
        return
      }
      deps.speechGate.setSessionState(state)
      if (state === 'listening' || state === 'speaking' || state === 'tool_pending') {
        deps.setPhase(state)
      }
    },
    onTranscriptStarted: () => {
      deps.speechGate.noteUserSpeechStarted()
      deps.hangupController.noteUserActivity()
    },
    onTranscriptDelta: (_id, text) => {
      deps.speechGate.noteUserSpeechDelta()
      deps.hangupController.noteUserActivity()
      deps.setUserSubtitle(text)
    },
    onTranscriptCompleted: (_id, text) => {
      deps.speechGate.noteUserSpeechCompleted()
      const clean = text.trim()
      deps.setUserSubtitle(clean)
      if (clean) {
        deps.appendTurn({ role: 'user', text: clean, timestamp: Date.now() })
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
      active.activeResponseId = responseId
      active.activeResponseText = ''
      deps.tracker.beginResponse(responseId)
      deps.audio.beginResponse()
      deps.setAssistantSubtitle('')
    },
    onResponseTextDelta: (responseId, delta) => {
      const active = isCurrent()
      if (!active) {
        return
      }
      active.activeResponseText += delta
      deps.tracker.appendText(responseId, delta)
      deps.setAssistantSubtitle(active.activeResponseText)
    },
    onResponseTextDone: (responseId, text) => {
      const active = isCurrent()
      if (!active) {
        return
      }
      active.activeResponseText = text
      deps.tracker.finishText(responseId, text)
      deps.setAssistantSubtitle(text)
    },
    onResponseAudioStarted: (responseId) => {
      deps.tracker.moreAudio(responseId)
    },
    onResponseAudioDone: (responseId, samples) => {
      deps.tracker.finishAudio(responseId, samples)
    },
    onAudioChunk: (chunk) => {
      deps.audio.writeAudio(chunk)
    },
    onResponseDone: (responseId) => {
      const active = isCurrent()
      if (!active) {
        return
      }
      deps.tracker.completeResponse(responseId)
      deps.audio.endResponse()
      const text = active.activeResponseText.trim()
      if (text) {
        deps.appendTurn({
          role: 'assistant',
          text,
          playedText: text,
          timestamp: Date.now()
        })
      }
      active.activeResponseId = null
      active.activeResponseText = ''
    },
    onResponseCanceled: (responseId) => {
      const active = isCurrent()
      if (!active || !responseId) {
        return
      }
      const frozen = deps.tracker.cancelResponse(responseId, deps.audio.playedSamples)
      deps.audio.cancelResponse()
      const fullText = active.activeResponseText.trim()
      const heardText = frozen?.playedText.trim() ?? ''
      if (fullText || heardText) {
        deps.appendTurn({
          role: 'assistant',
          text: fullText || heardText,
          playedText: heardText,
          interrupted: true,
          timestamp: Date.now()
        })
      }
      active.activeResponseId = null
      active.activeResponseText = ''
    },
    onToolCall: (call) => {
      if (!isCurrent()) {
        return
      }
      const wsClient = deps.getWsClient()
      void callRuntimeRpc<ButlerVoiceToolExecuteResult>(
        deps.runtimeTarget,
        'butlerVoice.executeTool',
        {
          callId: deps.callId,
          voiceSessionId: wsClient.sessionId,
          toolCallId: call.callId,
          name: call.name,
          argumentsJson: call.arguments,
          target: deps.target
        }
      )
        .then((result) => {
          deps.appendToolRecord(result.record)
          if (result.companionCard) {
            deps.appendCard(result.companionCard)
          }
          wsClient.sendToolResult(call.callId, result.output)
          const current = isCurrent()
          if (result.shouldEndCall && current) {
            current.pendingEndAfterDrain = true
            deps.hangupController.requestEndAfterDrain({
              farewellAlreadyStarted: current.activeResponseId !== null
            })
          }
        })
        .catch((error: unknown) => {
          wsClient.sendToolResult(call.callId, JSON.stringify({ error: errorMessage(error) }))
        })
    },
    onError: (err) => {
      if (err.fatal) {
        deps.setError(err.message)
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
