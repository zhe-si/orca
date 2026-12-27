import {
  ButlerVoiceWsClient,
  VOICE_ASR_MODEL_ID,
  VOICE_INPUT_FRAME_BYTES,
  VOICE_INPUT_SAMPLE_RATE,
  type ButlerVoiceClientSessionAuth,
  type VoiceWsFactory
} from '../../packages/butler-voice/src'

export type DoubaoAsrEvent =
  | { type: 'partial'; text?: string }
  | { type: 'final'; text?: string }
  | { type: 'error'; error?: string }

export type DoubaoAsrEventSink = (event: DoubaoAsrEvent) => void

function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || samples.length === 0) {
    return samples
  }
  const ratio = fromRate / toRate
  const outLen = Math.max(1, Math.floor(samples.length / ratio))
  const out = new Float32Array(outLen)
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio
    const low = Math.floor(pos)
    const high = Math.min(samples.length - 1, low + 1)
    const frac = pos - low
    out[i] = samples[low] * (1 - frac) + samples[high] * frac
  }
  return out
}

const MAX_ASR_AUDIO_SECONDS = 600
const MAX_ASR_AUDIO_SAMPLES = MAX_ASR_AUDIO_SECONDS * VOICE_INPUT_SAMPLE_RATE
const FINALIZE_WAIT_MS = 2_400
const TAIL_SILENCE_MS = 1_500
const TAIL_SILENCE_CHUNKS = Math.ceil(TAIL_SILENCE_MS / 20)
const TAIL_SILENCE_BATCH_SIZE = 5
const TAIL_SILENCE_BATCH_DELAY_MS = 35

export type DoubaoAsrSessionOptions = {
  readAuth: () => Promise<ButlerVoiceClientSessionAuth>
  sink: DoubaoAsrEventSink
  vocabulary?: readonly string[]
  silenceDurationMs?: number
  wsFactory?: VoiceWsFactory
  tailSilenceBatchDelayMs?: number
}

function float32ToPcm16Le(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    const value = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
    view.setInt16(i * 2, Math.round(value), true)
  }
  return bytes
}

/**
 * True streaming cloud dictation session backed by butler-parent/voice `doubao-asr-realtime-2.0`.
 * Emits incremental `partial` and utterance-final `final` events directly into Orca's SttEventSink.
 */
export class DoubaoAsrTranscriptionSession {
  private readonly readAuth: () => Promise<ButlerVoiceClientSessionAuth>
  private readonly sink: DoubaoAsrEventSink
  private readonly vocabulary: readonly string[]
  private readonly silenceDurationMs: number
  private readonly wsFactory?: VoiceWsFactory
  private readonly tailSilenceBatchDelayMs: number

  private client: ButlerVoiceWsClient | null = null
  private connectPromise: Promise<void> | null = null
  private queuedChunks: Uint8Array[] = []
  private pcmRemainder = new Uint8Array(0)
  private audioSamples = 0
  private canceled = false
  private finished = false
  private currentPartial = ''
  private lastUtteranceId = ''
  private hasEmittedFinal = false
  private latestError: string | null = null
  private finalizeWaiter: (() => void) | null = null

  constructor(options: DoubaoAsrSessionOptions) {
    this.readAuth = options.readAuth
    this.sink = options.sink
    this.vocabulary = options.vocabulary ?? []
    this.silenceDurationMs = options.silenceDurationMs ?? 1_200
    this.wsFactory = options.wsFactory
    this.tailSilenceBatchDelayMs = options.tailSilenceBatchDelayMs ?? TAIL_SILENCE_BATCH_DELAY_MS
  }

  /** Opens the WebSocket session eagerly during dictation start so audio streams with zero cold wait. */
  async start(): Promise<void> {
    if (this.connectPromise) {
      return this.connectPromise
    }
    this.connectPromise = this.openSession()
    return this.connectPromise
  }

  private async openSession(): Promise<void> {
    const auth = await this.readAuth()
    if (this.canceled) {
      return
    }
    const keywords = this.vocabulary
      .map((term) => term.trim())
      .filter((term) => term.length > 0 && term.length <= 128)
      .slice(0, 100)

    const client = new ButlerVoiceWsClient({
      onTranscriptStarted: (utteranceId) => {
        this.lastUtteranceId = utteranceId
      },
      onTranscriptDelta: (utteranceId, text) => {
        if (this.canceled) {
          return
        }
        this.lastUtteranceId = utteranceId
        this.currentPartial = text
        this.sink({ type: 'partial', text })
      },
      onTranscriptCompleted: (utteranceId, text) => {
        if (this.canceled) {
          return
        }
        this.lastUtteranceId = utteranceId
        const clean = text.trim()
        this.currentPartial = ''
        if (clean) {
          this.hasEmittedFinal = true
          this.sink({ type: 'final', text: clean })
        }
        if (this.finished) {
          this.finalizeWaiter?.()
        }
      },
      onError: (err) => {
        this.latestError = err.message
        if (!this.canceled) {
          this.sink({ type: 'error', error: err.message })
        }
        if (err.fatal) {
          this.finalizeWaiter?.()
        }
      },
      onClosed: () => {
        this.finalizeWaiter?.()
      }
    })
    this.client = client

    await client.connect({
      gatewayUrl: auth.gatewayUrl,
      apiKey: auth.apiKey,
      model: VOICE_ASR_MODEL_ID,
      audio: {
        input: { encoding: 's16le', rate: VOICE_INPUT_SAMPLE_RATE, channels: 1 }
      },
      options: {
        silenceDurationMs: this.silenceDurationMs,
        ...(keywords.length > 0 ? { keywords } : {})
      },
      wsFactory: this.wsFactory
    })

    if (this.canceled) {
      await client.close().catch(() => undefined)
      return
    }
    this.flushQueuedChunks()
  }

  /** Accepts renderer/mobile Float32 PCM chunks and streams 20ms 16kHz s16le frames upstream. */
  feedAudio(samples: Float32Array, sampleRate: number): boolean {
    if (this.canceled || this.finished) {
      return false
    }
    const room = MAX_ASR_AUDIO_SAMPLES - this.audioSamples
    if (room <= 0) {
      return false
    }
    const normalized = resampleLinear(samples, sampleRate, VOICE_INPUT_SAMPLE_RATE)
    const kept = normalized.length > room ? normalized.subarray(0, room) : normalized
    this.audioSamples += kept.length
    const pcm = float32ToPcm16Le(kept)
    this.pushPcmBytes(pcm)
    return this.audioSamples >= MAX_ASR_AUDIO_SAMPLES
  }

  private pushPcmBytes(chunk: Uint8Array): void {
    const combined =
      this.pcmRemainder.byteLength > 0 ? concatBytes(this.pcmRemainder, chunk) : chunk
    let offset = 0
    while (offset + VOICE_INPUT_FRAME_BYTES <= combined.byteLength) {
      const frame = combined.subarray(offset, offset + VOICE_INPUT_FRAME_BYTES)
      this.sendOrQueueFrame(new Uint8Array(frame))
      offset += VOICE_INPUT_FRAME_BYTES
    }
    this.pcmRemainder =
      offset < combined.byteLength ? new Uint8Array(combined.subarray(offset)) : new Uint8Array(0)
  }

  private sendOrQueueFrame(frame: Uint8Array): void {
    if (this.client && this.client.state !== 'pending' && this.client.state !== 'closed') {
      this.client.sendAudio(frame)
    } else {
      this.queuedChunks.push(frame)
    }
  }

  private flushQueuedChunks(): void {
    if (!this.client || this.client.state === 'pending' || this.client.state === 'closed') {
      return
    }
    const pending = this.queuedChunks
    this.queuedChunks = []
    for (const frame of pending) {
      this.client.sendAudio(frame)
    }
  }

  /** Flush remaining audio, send tail silence for ASR endpointing, and return any uncommitted text. */
  async finish(): Promise<string> {
    if (this.canceled) {
      return ''
    }
    this.finished = true
    try {
      if (this.connectPromise) {
        await this.connectPromise
      }
      if (this.client && this.client.state !== 'closed') {
        this.flushQueuedChunks()
        if (this.pcmRemainder.byteLength > 0) {
          this.client.sendAudio(this.pcmRemainder)
          this.pcmRemainder = new Uint8Array(0)
        }
        // Pace tail silence frames so we trigger ASR endpointing without bursting >200fps rate limits.
        const silence = new Uint8Array(VOICE_INPUT_FRAME_BYTES)
        for (let i = 0; i < TAIL_SILENCE_CHUNKS; i += 1) {
          const currentState: string = this.client?.state ?? 'closed'
          if (this.canceled || this.hasEmittedFinal || !this.client || currentState === 'closed') {
            break
          }
          this.client.sendAudio(silence)
          if (
            this.tailSilenceBatchDelayMs > 0 &&
            (i + 1) % TAIL_SILENCE_BATCH_SIZE === 0 &&
            i + 1 < TAIL_SILENCE_CHUNKS
          ) {
            await new Promise((resolve) => setTimeout(resolve, this.tailSilenceBatchDelayMs))
          }
        }
        const shouldAwaitFinal =
          !this.canceled &&
          (this.currentPartial.trim().length > 0 ||
            (this.audioSamples > 0 && !this.hasEmittedFinal))
        if (shouldAwaitFinal) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              this.finalizeWaiter = null
              resolve()
            }, FINALIZE_WAIT_MS)
            this.finalizeWaiter = () => {
              clearTimeout(timer)
              this.finalizeWaiter = null
              resolve()
            }
          })
        }
        await this.client.close()
      }
    } catch (error) {
      if (!this.hasEmittedFinal && !this.currentPartial) {
        throw error
      }
    } finally {
      this.client = null
      this.queuedChunks = []
      this.pcmRemainder = new Uint8Array(0)
    }

    if (this.latestError && !this.hasEmittedFinal && !this.currentPartial.trim()) {
      throw new Error(this.latestError)
    }
    const leftover = this.currentPartial.trim()
    this.currentPartial = ''
    return leftover
  }

  cancel(): void {
    this.canceled = true
    this.finished = true
    this.queuedChunks = []
    this.pcmRemainder = new Uint8Array(0)
    this.currentPartial = ''
    this.finalizeWaiter?.()
    if (this.client) {
      void this.client.close().catch(() => undefined)
      this.client = null
    }
  }

  get lastUtterance(): string {
    return this.lastUtteranceId
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength)
  out.set(a, 0)
  out.set(b, a.byteLength)
  return out
}
