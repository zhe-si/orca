export type HandsFreeDurationMinutes = 30 | 60

export type HandsFreeStandbyState = {
  active: boolean
  durationMinutes: HandsFreeDurationMinutes | null
  expiresAt: number | null
  wakePhrases: string[]
  lastReason: 'manual' | 'expired' | 'headset_removed' | 'woke' | null
}

const DEFAULT_WAKE_PHRASES = ['小秘书', '喂秘书', '秘书', 'hey butler']
const DEFAULT_VAD_RMS_THRESHOLD = 0.035

export type TimedHandsFreeStandbyOptions = {
  wakePhrases?: readonly string[]
  vadRmsThreshold?: number
  now?: () => number
  schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  cancelTimer?: (timer: ReturnType<typeof setTimeout>) => void
  onStateChange?: (state: HandsFreeStandbyState) => void
  onWakeTriggered: (source: 'wake_phrase' | 'vad_energy') => void
  onReleaseMic: () => void
}

/**
 * Explicit timed hands-free voice standby (30 / 60 minutes only, NEVER 24/7):
 * uses lightweight on-device RMS energy/VAD gating + configurable wake-phrase matching,
 * and immediately shuts down & releases the microphone on timeout or headset removal.
 */
export class TimedHandsFreeStandby {
  private readonly wakePhrases: string[]
  private readonly vadRmsThreshold: number
  private readonly now: () => number
  private readonly schedule: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  private readonly cancelTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly onStateChange?: (state: HandsFreeStandbyState) => void
  private readonly onWakeTriggered: (source: 'wake_phrase' | 'vad_energy') => void
  private readonly onReleaseMic: () => void

  private active = false
  private durationMinutes: HandsFreeDurationMinutes | null = null
  private expiresAt: number | null = null
  private lastReason: HandsFreeStandbyState['lastReason'] = null
  private expiryTimer: ReturnType<typeof setTimeout> | null = null
  private consecutiveActiveFrames = 0

  constructor(options: TimedHandsFreeStandbyOptions) {
    this.wakePhrases = (options.wakePhrases ?? DEFAULT_WAKE_PHRASES).map((p) =>
      p.trim().toLowerCase()
    )
    this.vadRmsThreshold = options.vadRmsThreshold ?? DEFAULT_VAD_RMS_THRESHOLD
    this.now = options.now ?? (() => Date.now())
    this.schedule = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs))
    this.cancelTimer = options.cancelTimer ?? ((timer) => clearTimeout(timer))
    this.onStateChange = options.onStateChange
    this.onWakeTriggered = options.onWakeTriggered
    this.onReleaseMic = options.onReleaseMic
  }

  getState(): HandsFreeStandbyState {
    return {
      active: this.active,
      durationMinutes: this.durationMinutes,
      expiresAt: this.expiresAt,
      wakePhrases: [...this.wakePhrases],
      lastReason: this.lastReason
    }
  }

  start(durationMinutes: HandsFreeDurationMinutes): void {
    this.clearTimer()
    const durationMs = durationMinutes * 60_000
    this.active = true
    this.durationMinutes = durationMinutes
    this.expiresAt = this.now() + durationMs
    this.lastReason = null
    this.consecutiveActiveFrames = 0
    this.expiryTimer = this.schedule(() => {
      this.expiryTimer = null
      this.stop('expired')
    }, durationMs)
    this.emitState()
  }

  stop(reason: 'manual' | 'expired' | 'headset_removed' | 'woke' = 'manual'): void {
    const wasActive = this.active
    this.clearTimer()
    this.active = false
    this.durationMinutes = null
    this.expiresAt = null
    this.consecutiveActiveFrames = 0
    this.lastReason = reason
    if (wasActive) {
      this.onReleaseMic()
    }
    this.emitState()
  }

  /** Automatically shuts down standby and releases microphone when headset is taken off. */
  onHeadsetRemoved(): void {
    if (this.active) {
      this.stop('headset_removed')
    }
  }

  /** On-device energy/VAD gate: requires 3 consecutive active frames above RMS threshold. */
  feedPcm16Frame(pcmBytes: Uint8Array): boolean {
    if (!this.active || pcmBytes.byteLength < 2) {
      return false
    }
    const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength)
    const sampleCount = Math.floor(pcmBytes.byteLength / 2)
    let sumSq = 0
    for (let i = 0; i < sampleCount; i += 1) {
      const normalized = view.getInt16(i * 2, true) / 32768
      sumSq += normalized * normalized
    }
    const rms = Math.sqrt(sumSq / Math.max(1, sampleCount))
    if (rms >= this.vadRmsThreshold) {
      this.consecutiveActiveFrames += 1
      return this.consecutiveActiveFrames >= 3
    }
    this.consecutiveActiveFrames = 0
    return false
  }

  /** Evaluates lightweight transcript snippet for configured wake phrase; opens full duplex on hit. */
  checkWakePhrase(transcript: string): boolean {
    if (!this.active) {
      return false
    }
    const lower = transcript.trim().toLowerCase()
    if (!lower) {
      return false
    }
    if (this.wakePhrases.some((phrase) => phrase.length > 0 && lower.includes(phrase))) {
      this.stop('woke')
      this.onWakeTriggered('wake_phrase')
      return true
    }
    return false
  }

  private clearTimer(): void {
    if (this.expiryTimer !== null) {
      this.cancelTimer(this.expiryTimer)
      this.expiryTimer = null
    }
  }

  private emitState(): void {
    this.onStateChange?.(this.getState())
  }
}
