import type { VoiceSessionState } from './voice-protocol'

export const DEFAULT_SPEECH_GATE_IDLE_MS = 1_500
export const DEFAULT_SPEECH_HOLD_TIMEOUT_MS = 5_000

export type PendingSpeechAnnouncement = {
  id: string
  text: string
  enqueuedAt: number
}

export type IdleSpeechGateOptions = {
  minUserIdleMs?: number
  userSpeechHoldTimeoutMs?: number
  now?: () => number
  schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  cancelTimer?: (timer: ReturnType<typeof setTimeout>) => void
  onSpeak: (announcement: PendingSpeechAnnouncement) => void | Promise<void>
  onPendingChange?: (pendingCount: number) => void
}

/**
 * Non-interrupting announcement gate for async background research results:
 * only invokes `say()` when session state === 'listening' AND no user speech
 * started/delta occurred within `minUserIdleMs` (default 1500ms).
 */
export class IdleSpeechGate {
  private readonly minUserIdleMs: number
  private readonly userSpeechHoldTimeoutMs: number
  private readonly now: () => number
  private readonly schedule: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  private readonly cancelTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly onSpeak: (announcement: PendingSpeechAnnouncement) => void | Promise<void>
  private readonly onPendingChange?: (pendingCount: number) => void

  private sessionState: VoiceSessionState = 'pending'
  private userSpeaking = false
  private lastUserSpeechActivityMs = 0
  private muted = false
  private disposed = false
  private queue: PendingSpeechAnnouncement[] = []
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private userSpeechHoldTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: IdleSpeechGateOptions) {
    this.minUserIdleMs = options.minUserIdleMs ?? DEFAULT_SPEECH_GATE_IDLE_MS
    this.userSpeechHoldTimeoutMs = options.userSpeechHoldTimeoutMs ?? DEFAULT_SPEECH_HOLD_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
    this.schedule = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs))
    this.cancelTimer = options.cancelTimer ?? ((timer) => clearTimeout(timer))
    this.onSpeak = options.onSpeak
    this.onPendingChange = options.onPendingChange
  }

  get pendingCount(): number {
    return this.queue.length
  }

  get hasPendingBadge(): boolean {
    return this.queue.length > 0
  }

  setSessionState(state: VoiceSessionState): void {
    this.sessionState = state
    if (state === 'closed') {
      this.dispose()
      return
    }
    this.tryFlush()
  }

  setMuted(muted: boolean): void {
    this.muted = muted
    if (!muted) {
      this.tryFlush()
    }
  }

  noteUserSpeechStarted(): void {
    this.userSpeaking = true
    this.lastUserSpeechActivityMs = this.now()
    this.clearRetryTimer()
    this.armUserSpeechHoldWatchdog()
  }

  noteUserSpeechDelta(): void {
    this.userSpeaking = true
    this.lastUserSpeechActivityMs = this.now()
    this.clearRetryTimer()
    this.armUserSpeechHoldWatchdog()
  }

  noteUserSpeechCompleted(): void {
    this.userSpeaking = false
    this.clearUserSpeechHoldTimer()
    this.lastUserSpeechActivityMs = this.now()
    this.tryFlush()
  }

  /** Releases userSpeaking latch when gateway emits input_audio_transcription.failed. */
  noteUserSpeechFailed(): void {
    this.userSpeaking = false
    this.clearUserSpeechHoldTimer()
    this.lastUserSpeechActivityMs = this.now()
    this.tryFlush()
  }

  enqueue(id: string, text: string): void {
    if (this.disposed) {
      return
    }
    const clean = text.trim()
    if (!clean) {
      return
    }
    if (this.queue.some((entry) => entry.id === id)) {
      return
    }
    this.queue.push({ id, text: clean, enqueuedAt: this.now() })
    this.onPendingChange?.(this.queue.length)
    this.tryFlush()
  }

  canSpeakNow(): boolean {
    if (this.disposed || this.muted || this.queue.length === 0) {
      return false
    }
    if (this.sessionState !== 'listening' || this.userSpeaking) {
      return false
    }
    if (this.lastUserSpeechActivityMs > 0) {
      const elapsed = this.now() - this.lastUserSpeechActivityMs
      if (elapsed < this.minUserIdleMs) {
        return false
      }
    }
    return true
  }

  tryFlush(): boolean {
    this.clearRetryTimer()
    if (this.disposed || this.queue.length === 0) {
      return false
    }
    if (this.sessionState !== 'listening' || this.muted || this.userSpeaking) {
      return false
    }
    if (this.lastUserSpeechActivityMs > 0) {
      const elapsed = this.now() - this.lastUserSpeechActivityMs
      if (elapsed < this.minUserIdleMs) {
        const remaining = Math.max(10, this.minUserIdleMs - elapsed)
        this.retryTimer = this.schedule(() => {
          this.retryTimer = null
          this.tryFlush()
        }, remaining)
        return false
      }
    }
    const next = this.queue.shift()
    if (!next) {
      return false
    }
    this.onPendingChange?.(this.queue.length)
    void Promise.resolve(this.onSpeak(next)).catch(() => undefined)
    return true
  }

  dispose(): void {
    this.disposed = true
    this.clearRetryTimer()
    this.clearUserSpeechHoldTimer()
    if (this.queue.length > 0) {
      this.queue = []
      this.onPendingChange?.(0)
    }
  }

  private armUserSpeechHoldWatchdog(): void {
    this.clearUserSpeechHoldTimer()
    if (this.disposed || this.userSpeechHoldTimeoutMs <= 0) {
      return
    }
    this.userSpeechHoldTimer = this.schedule(() => {
      this.userSpeechHoldTimer = null
      if (!this.disposed && this.userSpeaking) {
        this.userSpeaking = false
        this.tryFlush()
      }
    }, this.userSpeechHoldTimeoutMs)
  }

  private clearUserSpeechHoldTimer(): void {
    if (this.userSpeechHoldTimer !== null) {
      this.cancelTimer(this.userSpeechHoldTimer)
      this.userSpeechHoldTimer = null
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      this.cancelTimer(this.retryTimer)
      this.retryTimer = null
    }
  }
}
