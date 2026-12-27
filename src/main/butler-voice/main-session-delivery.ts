import { randomUUID } from 'node:crypto'
import { errorMessage } from '#shared/errors/error-message'
import { structuredAgentSessionMessageSendMutation } from '#shared/agent-session/requests/structured-agent-session-send-mutation'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type {
  ButlerVoiceSessionTarget,
  ButlerVoiceSummaryDeliveryMode
} from '../../packages/butler-voice/src'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'

export type MainSessionDeliveryOutcome = {
  delivered: boolean
  mode: ButlerVoiceSummaryDeliveryMode
  clientMessageId?: string
  error?: string
}

/**
 * Delivers an instruction or post-call summary directly into the target main session.
 * Uses Orca's native `delivery: 'queue-if-active'` so an active working agent queues cleanly without interruption.
 */
export async function deliverMessageToMainSession(
  runtimeHost: ButlerVoiceRuntimeHost,
  target: ButlerVoiceSessionTarget,
  text: string
): Promise<MainSessionDeliveryOutcome> {
  const clean = text.trim()
  if (!clean) {
    return { delivered: false, mode: 'delivery_failed', error: 'Message text is empty' }
  }

  if (target.sessionId && target.mode !== 'bridge') {
    let host = getStructuredAgentSessionHost()
    if (!host) {
      try {
        await runtimeHost.ensureStructuredAgentSessionHost()
        host = getStructuredAgentSessionHost()
      } catch {
        host = null
      }
    }
    if (host) {
      try {
        let expectedRuntimeFence: number | null = null
        try {
          const snapshot = await host.history({
            sessionId: target.sessionId,
            limit: 1,
            direction: 'tail'
          })
          const fence = snapshot.page.fence ?? (!snapshot.ok ? snapshot.fence : undefined)
          if (typeof fence === 'number' && fence > 0) {
            expectedRuntimeFence = fence
          }
        } catch {
          expectedRuntimeFence = null
        }

        const mutation = structuredAgentSessionMessageSendMutation({
          sessionId: target.sessionId,
          clientOperationId: `butler-voice-${randomUUID()}`,
          expectedRuntimeFence,
          delivery: 'queue-if-active',
          body: {
            kind: 'message',
            role: 'user',
            blocks: [{ type: 'text', text: clean }]
          }
        })

        const result = await host.send(
          {
            callerKey: 'butler-voice:secretary',
            userClient: 'desktop'
          },
          {
            ...mutation,
            userSend: true
          }
        )

        if (result.ok) {
          const wasQueued = 'queued' in result.value
          return {
            delivered: true,
            mode: wasQueued ? 'queued' : 'sent',
            clientMessageId: result.value.clientMessageId
          }
        }
        return {
          delivered: false,
          mode: 'delivery_failed',
          error: result.refusal.message
        }
      } catch (error) {
        return {
          delivered: false,
          mode: 'delivery_failed',
          error: errorMessage(error)
        }
      }
    }
  }

  if (target.paneKey) {
    try {
      const sent = await runtimeHost.sendToTerminalPane(target.paneKey, clean)
      if (sent) {
        return { delivered: true, mode: 'sent' }
      }
    } catch (error) {
      return {
        delivered: false,
        mode: 'delivery_failed',
        error: errorMessage(error)
      }
    }
  }

  return {
    delivered: false,
    mode: 'delivery_failed',
    error: 'No active structured session or terminal target is bound to this voice call.'
  }
}
