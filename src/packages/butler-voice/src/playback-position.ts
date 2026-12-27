/**
 * Two-tier speech playback cursor tracker ported from @butler/voice-sdk:
 * - Estimated tier: playedSamples / (sampleRate / EMA chars/sec), clamped to 2-10 chars/sec.
 * - Exact tier: once response.output_audio.done arrives with totalSamples, scales proportionally.
 * - Sentence-boundary freeze on cancel/barge-in: opened sentence counts as heard; unheard sentences stay excluded.
 */

const DEFAULT_CHARS_PER_SEC = 5
const RATE_EMA_ALPHA = 0.3
const MIN_CHARS_PER_SEC = 2
const MAX_CHARS_PER_SEC = 10

const SENTENCE_TERMINATORS = new Set([
  '。',
  '！',
  '？',
  '．',
  '；',
  '｡',
  '!',
  '?',
  ';',
  '…',
  '؟',
  '۔',
  '।',
  '॥'
])
const CLOSING_PUNCT = new Set(['”', '’', '』', '」', ')', '）', ']', '"', "'", '】', '》'])

export type PlaybackBasis = 'estimated' | 'exact'

export type PlaybackPosition = {
  responseId: string
  charIndex: number
  playedText: string
  unplayedText: string
  basis: PlaybackBasis
}

type ActiveResponse = {
  responseId: string
  text: string
  textDone: boolean
  totalSamples: number | null
  maxCharIndex: number
  frozen: PlaybackPosition | null
  rateRecorded: boolean
}

type SentenceSpan = {
  contentStart: number
  end: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function isAsciiAlnum(ch: string): boolean {
  if (ch.length === 0) {
    return false
  }
  const code = ch.charCodeAt(0)
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAsciiLetter(ch: string): boolean {
  if (ch.length === 0) {
    return false
  }
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function splitsSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) {
    return false
  }
  const before = text.charCodeAt(index - 1)
  const after = text.charCodeAt(index)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}

function isSentenceEnd(text: string, index: number): boolean {
  const ch = text[index]
  if (ch === undefined) {
    return false
  }
  if (SENTENCE_TERMINATORS.has(ch)) {
    return true
  }
  if (ch !== '.') {
    return false
  }
  const next = index + 1 < text.length ? text[index + 1] : ''
  if (next === '.' || isAsciiAlnum(next)) {
    return false
  }
  if (index >= 2 && text[index - 2] === '.' && isAsciiLetter(text[index - 1])) {
    return false
  }
  return true
}

function splitSentences(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = []
  const len = text.length
  let pos = 0
  while (pos < len) {
    let contentStart = pos
    while (contentStart < len && /\s/.test(text[contentStart])) {
      contentStart += 1
    }
    if (contentStart >= len) {
      break
    }
    let end = len
    for (let i = contentStart; i < len; i += 1) {
      if (isSentenceEnd(text, i)) {
        end = i + 1
        while (end < len && CLOSING_PUNCT.has(text[end])) {
          end += 1
        }
        break
      }
    }
    spans.push({ contentStart, end })
    pos = end
  }
  return spans
}

export function snapOpenedSentenceEnd(
  text: string,
  charIndex: number,
  audioPlayed: boolean
): number {
  const len = text.length
  if (len === 0 || !audioPlayed) {
    return 0
  }
  if (charIndex >= len) {
    return len
  }
  const spans = splitSentences(text)
  if (spans.length === 0) {
    const bounded = clamp(charIndex, 0, len)
    return splitsSurrogatePair(text, bounded) ? bounded - 1 : bounded
  }
  const effective = Math.max(charIndex, spans[0].contentStart + 1)
  let snapped = 0
  for (const span of spans) {
    if (span.contentStart < effective) {
      snapped = span.end
    } else {
      break
    }
  }
  const result = Math.min(len, Math.max(charIndex, snapped))
  return splitsSurrogatePair(text, result) ? result - 1 : result
}

export class PlaybackPositionTracker {
  private readonly sampleRate: number
  private charsPerSec = DEFAULT_CHARS_PER_SEC
  private current: ActiveResponse | null = null

  constructor(sampleRate: number) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new Error('Playback sample rate must be positive')
    }
    this.sampleRate = sampleRate
  }

  get estimatedRate(): number {
    return this.charsPerSec
  }

  beginResponse(responseId: string): void {
    this.current = {
      responseId,
      text: '',
      textDone: false,
      totalSamples: null,
      maxCharIndex: 0,
      frozen: null,
      rateRecorded: false
    }
  }

  appendText(responseId: string, delta: string): void {
    const active = this.activeOf(responseId)
    if (!active) {
      return
    }
    active.text += delta
    active.totalSamples = null
  }

  finishText(responseId: string, text: string): void {
    const active = this.activeOf(responseId)
    if (!active) {
      return
    }
    if (active.textDone && active.text !== text) {
      active.totalSamples = null
    }
    active.text = text
    active.textDone = true
    if (active.maxCharIndex > text.length) {
      active.maxCharIndex = text.length
    }
  }

  finishAudio(responseId: string, samples: number): void {
    const active = this.activeOf(responseId)
    if (!active) {
      return
    }
    if (Number.isFinite(samples) && samples >= 0) {
      active.totalSamples = samples
    }
  }

  moreAudio(responseId?: string): void {
    const active = this.current
    if (!active || active.frozen !== null) {
      return
    }
    if (responseId !== undefined && active.responseId !== responseId) {
      return
    }
    active.totalSamples = null
  }

  completeResponse(responseId: string): void {
    const active = this.activeOf(responseId)
    if (!active || active.rateRecorded) {
      return
    }
    active.rateRecorded = true
    if (
      !active.textDone ||
      active.totalSamples === null ||
      active.totalSamples <= 0 ||
      active.text.length === 0
    ) {
      return
    }
    const durationSec = active.totalSamples / this.sampleRate
    const measured = clamp(active.text.length / durationSec, MIN_CHARS_PER_SEC, MAX_CHARS_PER_SEC)
    this.charsPerSec = clamp(
      this.charsPerSec * (1 - RATE_EMA_ALPHA) + measured * RATE_EMA_ALPHA,
      MIN_CHARS_PER_SEC,
      MAX_CHARS_PER_SEC
    )
  }

  onDrained(): void {
    const active = this.current
    if (!active || active.frozen !== null) {
      return
    }
    if (active.totalSamples !== null && active.totalSamples > 0) {
      active.maxCharIndex = active.text.length
    }
  }

  cancelResponse(responseId: string | null, playedSamples: number): PlaybackPosition | null {
    const active = this.current
    if (!active) {
      return null
    }
    if (responseId !== null && active.responseId !== responseId) {
      return active.frozen
    }
    if (active.frozen !== null) {
      return active.frozen
    }
    const safeSamples = Number.isFinite(playedSamples) && playedSamples > 0 ? playedSamples : 0
    const live = this.compute(active, safeSamples)
    const snapped = snapOpenedSentenceEnd(active.text, live.charIndex, safeSamples > 0)
    active.maxCharIndex = snapped
    active.frozen = {
      responseId: active.responseId,
      charIndex: snapped,
      playedText: active.text.slice(0, snapped),
      unplayedText: active.text.slice(snapped),
      basis: live.basis
    }
    return active.frozen
  }

  position(playedSamples: number): PlaybackPosition | null {
    const active = this.current
    if (!active) {
      return null
    }
    if (active.frozen !== null) {
      return active.frozen
    }
    const safeSamples = Number.isFinite(playedSamples) && playedSamples > 0 ? playedSamples : 0
    return this.compute(active, safeSamples)
  }

  private activeOf(responseId: string): ActiveResponse | null {
    const active = this.current
    if (!active || active.responseId !== responseId || active.frozen !== null) {
      return null
    }
    return active
  }

  private compute(active: ActiveResponse, playedSamples: number): PlaybackPosition {
    const len = active.text.length
    let basis: PlaybackBasis
    let raw: number
    if (active.totalSamples !== null && active.totalSamples > 0) {
      basis = 'exact'
      raw = Math.floor((playedSamples / active.totalSamples) * len)
    } else {
      basis = 'estimated'
      const samplesPerChar = this.sampleRate / this.charsPerSec
      raw = Math.floor(playedSamples / samplesPerChar)
    }
    const bounded = clamp(raw, 0, len)
    const charIndex = Math.min(len, Math.max(active.maxCharIndex, bounded))
    active.maxCharIndex = charIndex
    const cut = splitsSurrogatePair(active.text, charIndex) ? charIndex - 1 : charIndex
    return {
      responseId: active.responseId,
      charIndex: cut,
      playedText: active.text.slice(0, cut),
      unplayedText: active.text.slice(cut),
      basis
    }
  }
}
