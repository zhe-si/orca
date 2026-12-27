import { randomUUID } from 'node:crypto'
import type {
  ButlerVoiceCompanionCard,
  ButlerVoiceHandoffDirection,
  ButlerVoiceHandoffPayload,
  ButlerVoiceSessionTarget,
  ButlerVoiceToolExecutionRecord,
  ButlerVoiceTranscriptTurn
} from '../../packages/butler-voice/src'

export const HANDOFF_TTL_MS = 28_000

export type HandoffInitiateInput = {
  voiceSessionId: string
  callId: string
  direction: ButlerVoiceHandoffDirection
  target: ButlerVoiceSessionTarget
  turns: readonly ButlerVoiceTranscriptTurn[]
  toolRecords: readonly ButlerVoiceToolExecutionRecord[]
  companionCards: readonly ButlerVoiceCompanionCard[]
}

export type HandoffRegistryOptions = {
  ttlMs?: number
  now?: () => number
  schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  cancelTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

type StoredHandoff = {
  payload: ButlerVoiceHandoffPayload
  timer: ReturnType<typeof setTimeout>
}

/**
 * Short-lived cross-device voice handoff broker aligned with the voice gateway's 30s
 * `resume.<sessionId>` retention window. Guarantees single-claim atomic handoff.
 */
export class VoiceHandoffRegistry {
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly schedule: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  private readonly cancelTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly pending = new Map<string, StoredHandoff>()

  constructor(options: HandoffRegistryOptions = {}) {
    this.ttlMs = options.ttlMs ?? HANDOFF_TTL_MS
    this.now = options.now ?? (() => Date.now())
    this.schedule = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs))
    this.cancelTimer = options.cancelTimer ?? ((timer) => clearTimeout(timer))
  }

  initiate(input: HandoffInitiateInput): ButlerVoiceHandoffPayload {
    const createdAt = this.now()
    const handoffId = `handoff_${randomUUID().slice(0, 12)}`
    const payload: ButlerVoiceHandoffPayload = {
      handoffId,
      voiceSessionId: input.voiceSessionId,
      callId: input.callId,
      direction: input.direction,
      target: input.target,
      turns: [...input.turns],
      toolRecords: [...input.toolRecords],
      companionCards: [...input.companionCards],
      createdAt,
      expiresAt: createdAt + this.ttlMs
    }
    const timer = this.schedule(() => {
      this.pending.delete(handoffId)
    }, this.ttlMs)
    this.pending.set(handoffId, { payload, timer })
    return payload
  }

  claim(handoffId: string): ButlerVoiceHandoffPayload | null {
    const entry = this.pending.get(handoffId)
    if (!entry) {
      return null
    }
    this.cancelTimer(entry.timer)
    this.pending.delete(handoffId)
    if (this.now() > entry.payload.expiresAt) {
      return null
    }
    return entry.payload
  }

  listPending(): ButlerVoiceHandoffPayload[] {
    const now = this.now()
    const active: ButlerVoiceHandoffPayload[] = []
    for (const [id, entry] of this.pending.entries()) {
      if (now > entry.payload.expiresAt) {
        this.cancelTimer(entry.timer)
        this.pending.delete(id)
        continue
      }
      active.push(entry.payload)
    }
    return active
  }

  dispose(): void {
    for (const entry of this.pending.values()) {
      this.cancelTimer(entry.timer)
    }
    this.pending.clear()
  }
}
