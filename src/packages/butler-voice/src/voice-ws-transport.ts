import type { VoiceServerEvent, VoiceSessionState } from './voice-protocol'

const WS_OPEN = 1
const CONNECT_TIMEOUT_MS = 10_000

export type VoiceWsLike = {
  readonly readyState: number
  readonly bufferedAmount: number
  binaryType: string
  send(data: string | Uint8Array | ArrayBuffer): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
}

export type VoiceWsFactory = (url: string, protocols: string[]) => VoiceWsLike

export type ButlerVoiceClientHandlers = {
  onStateChange?: (state: VoiceSessionState, previous: VoiceSessionState) => void
  onTranscriptStarted?: (utteranceId: string) => void
  onTranscriptDelta?: (utteranceId: string, text: string, revision: number) => void
  onTranscriptCompleted?: (utteranceId: string, text: string) => void
  onTranscriptFailed?: (
    utteranceId: string | undefined,
    error: { code: string; message: string }
  ) => void
  onSegment?: (segmentId: string, utteranceId: string, text: string, index: number) => void
  onResponseCreated?: (responseId: string) => void
  onResponseTextDelta?: (responseId: string, delta: string) => void
  onResponseTextDone?: (responseId: string, text: string) => void
  onResponseAudioStarted?: (responseId: string) => void
  onResponseAudioDone?: (responseId: string, samples: number) => void
  onResponseDone?: (responseId: string, usage?: Record<string, number>) => void
  onResponseCanceled?: (responseId: string | null, reason: 'client' | 'barge_in' | 'server') => void
  onAudioChunk?: (chunk: Uint8Array) => void
  onToolCall?: (call: { callId: string; name: string; arguments: string; batchId: string }) => void
  onContextInjected?: (items: { id?: string; role: string; text: string }[]) => void
  onError?: (error: { code: string; message: string; fatal: boolean }) => void
  onResumed?: (state: VoiceSessionState) => void
  onClosed?: (reason: string | null) => void
}

export function readWsEventData(rawEvent: unknown): unknown {
  if (typeof rawEvent === 'object' && rawEvent !== null && 'data' in rawEvent) {
    return rawEvent.data
  }
  return undefined
}

export function readWsCloseInfo(rawEvent: unknown): { code: number; wasClean: boolean } {
  if (typeof rawEvent !== 'object' || rawEvent === null) {
    return { code: 1006, wasClean: false }
  }
  const code = 'code' in rawEvent && typeof rawEvent.code === 'number' ? rawEvent.code : 1006
  const wasClean =
    'wasClean' in rawEvent && typeof rawEvent.wasClean === 'boolean' ? rawEvent.wasClean : false
  return { code, wasClean }
}

export function parseVoiceServerEvent(raw: string): VoiceServerEvent | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('type' in parsed) ||
    typeof parsed.type !== 'string'
  ) {
    return null
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated non-null JSON object with string `type` discriminator matching @butler/voice-protocol v1 wire envelope.
  return parsed as VoiceServerEvent
}

export function defaultVoiceWsFactory(url: string, protocols: string[]): VoiceWsLike {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('WebSocket implementation is unavailable in this runtime')
  }
  const raw = new globalThis.WebSocket(url, protocols)
  return {
    get readyState() {
      return raw.readyState
    },
    get bufferedAmount() {
      return raw.bufferedAmount
    },
    get binaryType() {
      return raw.binaryType
    },
    set binaryType(value: string) {
      raw.binaryType = value === 'blob' ? 'blob' : 'arraybuffer'
    },
    send(data) {
      raw.send(data instanceof Uint8Array ? new Uint8Array(data) : data)
    },
    close(code, reason) {
      raw.close(code, reason)
    },
    addEventListener(type, listener) {
      raw.addEventListener(type, listener)
    },
    removeEventListener(type, listener) {
      raw.removeEventListener(type, listener)
    }
  }
}

export function openVoiceSocketAndWait<T extends VoiceServerEvent>(
  wsFactory: VoiceWsFactory,
  url: string,
  protocols: string[],
  predicate: (event: VoiceServerEvent) => event is T,
  timeoutMs: number,
  timeoutMessage: string
): Promise<{ socket: VoiceWsLike; event: T }> {
  return new Promise((resolve, reject) => {
    let socket: VoiceWsLike
    try {
      socket = wsFactory(url, protocols)
    } catch {
      reject(new Error('Voice WebSocket handshake failed: check gateway URL and API key'))
      return
    }
    socket.binaryType = 'arraybuffer'
    let opened = false
    let settled = false
    const settle = (fn: () => void): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(connectTimer)
      clearTimeout(eventTimer)
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('error', onError)
      socket.removeEventListener('close', onClose)
      socket.removeEventListener('message', onMessage)
      fn()
    }
    const onOpen = (): void => {
      opened = true
      clearTimeout(connectTimer)
    }
    const onMessage = (rawEvent: unknown): void => {
      const data = readWsEventData(rawEvent)
      if (typeof data !== 'string') {
        return
      }
      const ev = parseVoiceServerEvent(data)
      if (!ev) {
        return
      }
      if (ev.type === 'error') {
        settle(() => reject(new Error(`${ev.error.code}: ${ev.error.message}`)))
        return
      }
      if (predicate(ev)) {
        settle(() => resolve({ socket, event: ev }))
      }
    }
    const onError = (): void =>
      settle(() => {
        try {
          socket.close()
        } catch {
          // ignore
        }
        reject(new Error('Voice WebSocket handshake failed: check gateway URL and API key'))
      })
    const onClose = (ev: unknown): void => {
      const { code } = readWsCloseInfo(ev)
      const phase = opened ? 'during setup' : 'before open'
      settle(() =>
        reject(
          new Error(`Voice WebSocket closed ${phase} (code ${code}): check gateway URL and API key`)
        )
      )
    }
    const connectTimer = setTimeout(() => {
      if (opened) {
        return
      }
      settle(() => {
        try {
          socket.close()
        } catch {
          // ignore
        }
        reject(new Error('Voice WebSocket handshake timed out'))
      })
    }, CONNECT_TIMEOUT_MS)
    const eventTimer = setTimeout(() => {
      settle(() => {
        try {
          socket.close()
        } catch {
          // ignore
        }
        reject(new Error(timeoutMessage))
      })
    }, timeoutMs)

    socket.addEventListener('open', onOpen)
    socket.addEventListener('message', onMessage)
    socket.addEventListener('error', onError)
    socket.addEventListener('close', onClose)
  })
}

export function waitForVoiceServerEvent<T extends VoiceServerEvent>(
  socket: VoiceWsLike,
  predicate: (event: VoiceServerEvent) => event is T,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false
    const settle = (fn: () => void): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('close', onClose)
      fn()
    }
    const onMessage = (rawEvent: unknown): void => {
      const data = readWsEventData(rawEvent)
      if (typeof data !== 'string') {
        return
      }
      const ev = parseVoiceServerEvent(data)
      if (!ev) {
        return
      }
      if (ev.type === 'error') {
        settle(() => reject(new Error(`${ev.error.code}: ${ev.error.message}`)))
        return
      }
      if (predicate(ev)) {
        settle(() => resolve(ev))
      }
    }
    const onClose = (ev: unknown): void => {
      const { code } = readWsCloseInfo(ev)
      settle(() => reject(new Error(`Voice WebSocket closed during setup (code ${code})`)))
    }
    const timer = setTimeout(() => settle(() => reject(new Error(timeoutMessage))), timeoutMs)
    socket.addEventListener('message', onMessage)
    socket.addEventListener('close', onClose)
  })
}

export function dispatchVoiceServerEvent(
  event: VoiceServerEvent,
  handlers: ButlerVoiceClientHandlers,
  controls: {
    getState: () => VoiceSessionState
    transitionState: (next: VoiceSessionState) => void
    closeSocketAndFinish: (reason: string | null) => void
  }
): void {
  const exitToolPendingToSpeaking = (): void => {
    if (controls.getState() === 'tool_pending') {
      controls.transitionState('speaking')
    }
  }
  switch (event.type) {
    case 'input_audio_transcription.started':
      handlers.onTranscriptStarted?.(event.utterance_id)
      break
    case 'input_audio_transcription.delta':
      handlers.onTranscriptDelta?.(event.utterance_id, event.text, event.revision)
      break
    case 'input_audio_transcription.completed':
      handlers.onTranscriptCompleted?.(event.utterance_id, event.text)
      break
    case 'input_audio_transcription.failed':
      handlers.onTranscriptFailed?.(event.utterance_id, event.error)
      break
    case 'transcription.segment':
      handlers.onSegment?.(event.segment_id, event.utterance_id, event.text, event.index)
      break
    case 'response.created':
      controls.transitionState('speaking')
      handlers.onResponseCreated?.(event.response_id)
      break
    case 'response.output_text.delta':
      exitToolPendingToSpeaking()
      handlers.onResponseTextDelta?.(event.response_id, event.delta)
      break
    case 'response.output_text.done':
      exitToolPendingToSpeaking()
      handlers.onResponseTextDone?.(event.response_id, event.text)
      break
    case 'response.output_audio.started':
      exitToolPendingToSpeaking()
      handlers.onResponseAudioStarted?.(event.response_id)
      break
    case 'response.output_audio.done':
      handlers.onResponseAudioDone?.(event.response_id, event.samples)
      break
    case 'response.done':
      controls.transitionState('listening')
      handlers.onResponseDone?.(event.response_id, event.usage)
      break
    case 'response.canceled':
      if (event.response_id) {
        controls.transitionState('listening')
      }
      handlers.onResponseCanceled?.(event.response_id ?? null, event.reason)
      break
    case 'tool.call':
      controls.transitionState('tool_pending')
      handlers.onToolCall?.({
        callId: event.call_id,
        name: event.name,
        arguments: event.arguments,
        batchId: event.batch_id
      })
      break
    case 'conversation.item.added':
      if (event.source === 'inject') {
        handlers.onContextInjected?.(event.items)
      }
      break
    case 'error':
      handlers.onError?.({
        code: event.error.code,
        message: event.error.message,
        fatal: event.error.fatal
      })
      break
    case 'session.closed':
      controls.closeSocketAndFinish(event.reason)
      break
    case 'session.created':
    case 'session.updated':
    case 'session.resumed':
    case 'input_audio_buffer.committed':
    case 'context.injected':
      break
  }
}

export function isSocketOpen(socket: VoiceWsLike | null): socket is VoiceWsLike {
  return socket !== null && socket.readyState === WS_OPEN
}
