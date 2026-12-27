import {
  ButlerVoiceBuildBriefParams,
  ButlerVoiceEventsSubscribeParams,
  ButlerVoiceExecuteToolParams,
  ButlerVoiceFinishCallParams,
  ButlerVoiceRegisterCallParams,
  ButlerVoiceSaveConfigParams
} from '#shared/rpc-contract/butler-voice/butler-voice-params'
import { defineMethod, defineStreamingMethod } from '../../core'

let eventSubSeq = 0

export const BUTLER_VOICE_METHODS = [
  defineMethod({
    name: 'butlerVoice.getConfig',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'paired-desktop', teammate: 'refused' },
    params: null,
    handler: (_params, { runtime }) => runtime.parts.butlerVoice.getConfig()
  }),
  defineMethod({
    name: 'butlerVoice.saveConfig',
    permission: 'settings-write',
    share: 'not-shared',
    callers: { phone: 'paired-desktop', teammate: 'refused' },
    params: ButlerVoiceSaveConfigParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.saveConfig(params)
  }),
  defineMethod({
    name: 'butlerVoice.clearConfig',
    permission: 'settings-write',
    share: 'not-shared',
    callers: { phone: 'paired-desktop', teammate: 'refused' },
    params: null,
    handler: (_params, { runtime }) => runtime.parts.butlerVoice.clearConfig()
  }),
  defineMethod({
    name: 'butlerVoice.getClientSessionAuth',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'paired-desktop', teammate: 'refused' },
    params: null,
    handler: (_params, { runtime }) => runtime.parts.butlerVoice.getClientSessionAuth()
  }),
  defineMethod({
    name: 'butlerVoice.buildSessionBrief',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceBuildBriefParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.buildSessionBrief(params.target)
  }),
  defineMethod({
    name: 'butlerVoice.registerCall',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceRegisterCallParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.registerCall(params)
  }),
  defineMethod({
    name: 'butlerVoice.executeTool',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceExecuteToolParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.executeTool(params)
  }),
  defineMethod({
    name: 'butlerVoice.finishCall',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceFinishCallParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.finishCall(params)
  }),
  defineStreamingMethod({
    name: 'butlerVoice.eventsSubscribe',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceEventsSubscribeParams,
    handler: (params, { runtime, signal, connectionId, requestId }, emit) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve()
          return
        }
        const key = `butler-voice:${connectionId ?? 'local'}:${++eventSubSeq}`
        const stopListening = runtime.parts.butlerVoice.subscribeEvents((event) => {
          if (params.callId && 'callId' in event && event.callId !== params.callId) {
            return
          }
          emit(event)
        })
        const close = (): void => runtime.cleanupSubscription(key)
        runtime.registerSubscriptionCleanup(
          key,
          () => {
            stopListening()
            signal?.removeEventListener('abort', close)
            emit({ type: 'end' })
            resolve()
          },
          connectionId,
          requestId
        )
        signal?.addEventListener('abort', close, { once: true })
        if (signal?.aborted) {
          close()
        }
      })
  })
]
