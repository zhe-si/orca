import * as z from 'zod'
import { bindDeferredRpcOperation, defineRpcOperation } from '../transport/rpc/rpc-operation'
import { rpcResultVariant } from '../transport/rpc/rpc-operation-result-reader'

const anyReplySchema = z.unknown()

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
