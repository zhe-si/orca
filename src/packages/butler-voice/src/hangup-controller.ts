export const DEFAULT_SILENCE_TIMEOUT_MS = 90_000
export const DEFAULT_SILENCE_CONFIRM_MS = 15_000
export const DEFAULT_END_DRAIN_FALLBACK_MS = 5_000
export const SILENCE_CHECK_PROMPT = '老板还在吗？没事我先挂了。'

const LOCAL_END_PHRASE_PATTERNS: readonly RegExp[] = [
  /^(?:(?:好了|行|好吧|可以|那就)[，,、\s]*)?(?:结束通话|挂断电话|挂断通话|挂了吧|先挂了吧|先挂了|挂电话吧|就先这样挂吧)(?:吧)?[。！!？?\s]*$/,
  /^(?:(?:ok|okay|alright|please)[,\s]+)?(?:end\s+(?:the\s+)?call|hang\s+up(?:\s+now)?)[.!?\s]*$/i
]

export type HangupReason =
  | 'semantic_tool'
  | 'headset_button'
  | 'local_phrase'
  | 'silence_timeout'
  | 'manual'

export type HangupControllerOptions = {
  silenceTimeoutMs?: number
  silenceConfirmMs?: number
  drainFallbackMs?: number
  schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  cancelTimer?: (timer: ReturnType<typeof setTimeout>) => void
  onSilenceCheck: (prompt: string) => void
  onHangup: (reason: HangupReason) => void
}

/** Hard local rule fallback for explicit hangup phrases so ending never depends solely on LLM tool calls. */
export function matchesLocalEndPhrase(text: string): boolean {
  const clean = text.trim()
  if (!clean || clean.length > 24) {
    return false
  }
  return LOCAL_END_PHRASE_PATTERNS.some((pattern) => pattern.test(clean))
}

/**
 * Coordinates all four natural call-ending paths without using setInterval:
 * 1. Semantic `end_voice_call` tool call -> waits for audio drain (with bounded fallback) then hangs up.
 * 2. Physical headset disconnect (`triggerHeadsetDisconnect`) -> immediate graceful hangup.
 * 3. Local hard-rule spoken end phrase (`checkUserUtterance`) -> immediate graceful hangup.
 * 4. Silence timeout (default 90s -> soft check-in -> 15s wait -> graceful hangup).
 */
export class CallHangupController {
  private readonly silenceTimeoutMs: number
  private readonly silenceConfirmMs: number
  private readonly drainFallbackMs: number
  private readonly schedule: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  private readonly cancelTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly onSilenceCheck: (prompt: string) => void
  private readonly onHangup: (reason: HangupReason) => void

  private silenceTimer: ReturnType<typeof setTimeout> | null = null
  private confirmTimer: ReturnType<typeof setTimeout> | null = null
  private drainTimer: ReturnType<typeof setTimeout> | null = null
  private pendingDrainEnd = false
  private farewellResponseStarted = false
  private awaitingSilenceConfirm = false
  private disposed = false

  constructor(options: HangupControllerOptions) {
    this.silenceTimeoutMs = options.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS
    this.silenceConfirmMs = options.silenceConfirmMs ?? DEFAULT_SILENCE_CONFIRM_MS
    this.drainFallbackMs = options.drainFallbackMs ?? DEFAULT_END_DRAIN_FALLBACK_MS
    this.schedule = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs))
    this.cancelTimer = options.cancelTimer ?? ((timer) => clearTimeout(timer))
    this.onSilenceCheck = options.onSilenceCheck
    this.onHangup = options.onHangup
  }

  start(): void {
    if (this.disposed) {
      return
    }
    this.armSilenceWatchdog()
  }

  noteUserActivity(): void {
    if (this.disposed) {
      return
    }
    this.awaitingSilenceConfirm = false
    this.clearConfirmTimer()
    this.armSilenceWatchdog()
  }

  noteAssistantActivity(): void {
    if (this.disposed) {
      return
    }
    if (this.pendingDrainEnd) {
      this.farewellResponseStarted = true
      return
    }
    if (this.awaitingSilenceConfirm) {
      return
    }
    this.armSilenceWatchdog()
  }

  /** Evaluates a completed user utterance against local hard-rule end phrases. */
  checkUserUtterance(text: string): boolean {
    if (this.disposed) {
      return false
    }
    if (matchesLocalEndPhrase(text)) {
      this.triggerHangup('local_phrase')
      return true
    }
    this.noteUserActivity()
    return false
  }

  /**
   * Arms path 1: waits for the assistant's farewell playback to start and drain
   * (preventing a stale drain from an earlier turn from cutting off the goodbye),
   * with a bounded fallback timer in case the model ends silently.
   */
  requestEndAfterDrain(options?: { farewellAlreadyStarted?: boolean }): void {
    if (this.disposed || this.pendingDrainEnd) {
      return
    }
    this.pendingDrainEnd = true
    this.farewellResponseStarted = options?.farewellAlreadyStarted ?? false
    this.clearSilenceTimers()
    this.drainTimer = this.schedule(() => {
      this.drainTimer = null
      if (this.pendingDrainEnd) {
        this.triggerHangup('semantic_tool')
      }
    }, this.drainFallbackMs)
  }

  /** Called when audio playback buffer finishes draining. */
  onAudioDrained(): void {
    if (this.disposed || !this.pendingDrainEnd || !this.farewellResponseStarted) {
      return
    }
    this.triggerHangup('semantic_tool')
  }

  /** Path 2: physical Bluetooth headset button or telecom onDisconnect(). */
  triggerHeadsetDisconnect(): void {
    this.triggerHangup('headset_button')
  }

  dispose(): void {
    this.disposed = true
    this.pendingDrainEnd = false
    this.awaitingSilenceConfirm = false
    this.clearAllTimers()
  }

  private armSilenceWatchdog(): void {
    this.clearSilenceTimer()
    if (this.silenceTimeoutMs <= 0 || this.pendingDrainEnd || this.disposed) {
      return
    }
    this.silenceTimer = this.schedule(() => {
      this.silenceTimer = null
      if (this.disposed || this.pendingDrainEnd) {
        return
      }
      this.awaitingSilenceConfirm = true
      this.onSilenceCheck(SILENCE_CHECK_PROMPT)
      this.clearConfirmTimer()
      this.confirmTimer = this.schedule(() => {
        this.confirmTimer = null
        if (!this.disposed && this.awaitingSilenceConfirm) {
          this.triggerHangup('silence_timeout')
        }
      }, this.silenceConfirmMs)
    }, this.silenceTimeoutMs)
  }

  private triggerHangup(reason: HangupReason): void {
    if (this.disposed) {
      return
    }
    this.dispose()
    this.onHangup(reason)
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer !== null) {
      this.cancelTimer(this.silenceTimer)
      this.silenceTimer = null
    }
  }

  private clearConfirmTimer(): void {
    if (this.confirmTimer !== null) {
      this.cancelTimer(this.confirmTimer)
      this.confirmTimer = null
    }
  }

  private clearSilenceTimers(): void {
    this.clearSilenceTimer()
    this.clearConfirmTimer()
  }

  private clearAllTimers(): void {
    this.clearSilenceTimers()
    if (this.drainTimer !== null) {
      this.cancelTimer(this.drainTimer)
      this.drainTimer = null
    }
  }
}
