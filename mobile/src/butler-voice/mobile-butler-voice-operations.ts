import * as z from 'zod'
import { bindDeferredRpcOperation, defineRpcOperation } from '../transport/rpc/rpc-operation'
import { rpcResultVariant } from '../transport/rpc/rpc-operation-result-reader'
import type { RpcResponse } from '../transport/rpc/rpc-wire-types'
import type { UnvalidatedRpcRequestPort } from '../transport/rpc/unvalidated-rpc-request-port'

const anyReplySchema = z.unknown()

export async function runButlerVoiceOp<P>(
  op: Readonly<{
    request: (client: UnvalidatedRpcRequestPort, params: P) => Promise<RpcResponse>
    interpret: (response: RpcResponse) => unknown
  }>,
  client: UnvalidatedRpcRequestPort,
  params: P
): Promise<unknown> {
  const response = await op.request(client, params)
  return op.interpret(response)
}

export const butlerVoiceAuthRead = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.client-session-auth',
    method: 'butlerVoice.getClientSessionAuth',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-auth', anyReplySchema)
  })
)

export const butlerVoiceBriefRead = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.session-brief',
    method: 'butlerVoice.buildSessionBrief',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-brief', anyReplySchema)
  })
)

export const butlerVoiceCallRegister = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.register-call',
    method: 'butlerVoice.registerCall',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-register', anyReplySchema)
  })
)

export const butlerVoiceToolExecute = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.execute-tool',
    method: 'butlerVoice.executeTool',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-tool', anyReplySchema)
  })
)

export const butlerVoiceCallFinish = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.finish-call',
    method: 'butlerVoice.finishCall',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-finish', anyReplySchema)
  })
)

export const butlerVoiceAnswerIncoming = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.answer-incoming-call',
    method: 'butlerVoice.answerIncomingCall',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-answer', anyReplySchema)
  })
)

export const butlerVoiceDeclineIncoming = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.decline-incoming-call',
    method: 'butlerVoice.declineIncomingCall',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-decline', anyReplySchema)
  })
)

export const butlerVoiceInitiateHandoff = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.initiate-handoff',
    method: 'butlerVoice.initiateHandoff',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-handoff-init', anyReplySchema)
  })
)

export const butlerVoiceClaimHandoff = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.claim-handoff',
    method: 'butlerVoice.claimHandoff',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-handoff-claim', anyReplySchema)
  })
)

export const butlerVoiceSignalingCredsRead = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.signaling-credentials',
    method: 'butlerVoice.getSignalingCredentials',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-signaling-creds', anyReplySchema)
  })
)

export const butlerVoiceSignalingStatusRead = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.signaling-status',
    method: 'butlerVoice.getSignalingStatus',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-signaling-status', anyReplySchema)
  })
)

export const butlerVoicePlaceCall = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'butlerVoice.place-call',
    method: 'butlerVoice.placeCall',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('butler-voice-place-call', anyReplySchema)
  })
)
