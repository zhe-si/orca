import {
  ButlerVoiceBuildBriefParams,
  ButlerVoiceCallIdParams,
  ButlerVoiceClaimHandoffParams,
  ButlerVoiceEventsSubscribeParams,
  ButlerVoiceExecuteToolParams,
  ButlerVoiceFinishCallParams,
  ButlerVoiceInitiateHandoffParams,
  ButlerVoicePlaceCallParams,
  ButlerVoiceRegisterCallParams,
  ButlerVoiceSaveConfigParams,
  ButlerVoiceSaveSwitchboardConfigParams,
  ButlerVoiceSubscribeTaskCallParams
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
    name: 'butlerVoice.getSwitchboardConfig',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'paired-desktop', teammate: 'refused' },
    params: null,
    handler: (_params, { runtime }) => runtime.parts.butlerVoice.getSwitchboardConfig()
  }),
  defineMethod({
    name: 'butlerVoice.saveSwitchboardConfig',
    permission: 'settings-write',
    share: 'not-shared',
    callers: { phone: 'paired-desktop', teammate: 'refused' },
    params: ButlerVoiceSaveSwitchboardConfigParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.saveSwitchboardConfig(params)
  }),
  defineMethod({
    name: 'butlerVoice.answerIncomingCall',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceCallIdParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.answerIncomingCall(params.callId)
  }),
  defineMethod({
    name: 'butlerVoice.declineIncomingCall',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceCallIdParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.declineIncomingCall(params.callId)
  }),
  defineMethod({
    name: 'butlerVoice.subscribeTaskCall',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceSubscribeTaskCallParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.subscribeTaskCall(params)
  }),
  defineMethod({
    name: 'butlerVoice.initiateHandoff',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceInitiateHandoffParams,
    handler: (params, { runtime }) => runtime.parts.butlerVoice.initiateHandoff(params)
  }),
  defineMethod({
    name: 'butlerVoice.claimHandoff',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoiceClaimHandoffParams,
    handler: (params, { runtime }) =>
      runtime.parts.butlerVoice.claimHandoff(params.handoffId, params.claimedBy)
  }),
  defineMethod({
    name: 'butlerVoice.getClientSessionAuth',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: null,
    handler: (_params, { runtime }) => runtime.parts.butlerVoice.getClientSessionAuth()
  }),
  defineMethod({
    name: 'butlerVoice.getSignalingCredentials',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: null,
    handler: (_params, { runtime }) => runtime.parts.butlerVoice.getSignalingCredentials()
  }),
  defineMethod({
    name: 'butlerVoice.getSignalingStatus',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: null,
    handler: (_params, { runtime }) => runtime.parts.butlerVoice.getSignalingStatus()
  }),
  defineMethod({
    name: 'butlerVoice.placeCall',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'execution-host', teammate: 'refused' },
    params: ButlerVoicePlaceCallParams,
    handler: (params, { runtime }) =>
      runtime.parts.butlerVoice.placeOutboundCall({
        ...params,
        reason: params.reason ?? ''
      })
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
    handler: (params, { runtime, signal, connectionId, requestId, clientKind, windowKey }, emit) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve()
          return
        }
        const key = `butler-voice:${connectionId ?? 'local'}:${++eventSubSeq}`
        const receivesIncomingCalls =
          !params.callId &&
          params.role !== 'desktop' &&
          params.role !== 'call' &&
          (clientKind === 'mobile' || params.role === 'mobile' || !windowKey)
        const stopListening = runtime.parts.butlerVoice.subscribeEvents(
          (event) => {
            if (
              params.callId &&
              'callId' in event &&
              event.type !== 'incoming-call-canceled' &&
              event.callId !== params.callId
            ) {
              return
            }
            emit(event)
          },
          { receivesIncomingCalls }
        )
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
