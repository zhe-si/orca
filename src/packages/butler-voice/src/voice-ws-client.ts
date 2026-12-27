import {
  buildVoiceSubprotocols,
  MAX_CLIENT_FRAME_BYTES,
  toVoiceWsUrl,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_SAMPLE_RATE,
  VOICE_PROTOCOL_VERSION,
  type VoiceAudioFormat,
  type VoiceClientEvent,
  type VoiceMessageItem,
  type VoiceServerEvent,
  type VoiceSessionState,
  type VoiceToolDefinition
} from './voice-protocol'
import {
  defaultVoiceWsFactory,
  dispatchVoiceServerEvent,
  isSocketOpen,
  openVoiceSocketAndWait,
  parseVoiceServerEvent,
  readWsCloseInfo,
  readWsEventData,
  waitForVoiceServerEvent,
  type ButlerVoiceClientHandlers,
  type VoiceWsFactory,
  type VoiceWsLike
} from './voice-ws-transport'

export type { ButlerVoiceClientHandlers, VoiceWsFactory, VoiceWsLike } from './voice-ws-transport'

const CONFIGURE_TIMEOUT_MS = 15_000
const CLOSE_TIMEOUT_MS = 4_000
const RECONNECT_DELAY_MS = 300
const MAX_BUFFERED_AUDIO_BYTES = 64 * 1024

export type ButlerVoiceConnectParams = {
  gatewayUrl: string
  apiKey: string
  model: string
  instructions?: string
  tools?: readonly VoiceToolDefinition[]
  context?: readonly VoiceMessageItem[]
  greeting?: string
  toolTimeoutMs?: number
  audio?: {
    input?: VoiceAudioFormat
    output?: VoiceAudioFormat
  }
  options?: Record<string, unknown>
  wsFactory?: VoiceWsFactory
}

export type ButlerVoiceResumeParams = {
  gatewayUrl: string
  apiKey: string
  sessionId: string
  wsFactory?: VoiceWsFactory
}

const WS_OPEN = 1
const WS_CONNECTING = 0

let eventSequence = 0

function nextEventId(): string {
  eventSequence += 1
  return `evt_${Date.now().toString(36)}_${eventSequence.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Cross-environment @butler/voice-protocol v1 client (Electron renderer, Node main, React Native).
 * Supports both full-duplex dialogue (`doubao-dialogue-1.2.6.1`) and streaming ASR (`doubao-asr-realtime-2.0`).
 */
export class ButlerVoiceWsClient {
  private socket: VoiceWsLike | null = null
  private wsUrl = ''
  private apiKey = ''
  private wsFactory: VoiceWsFactory = defaultVoiceWsFactory
  private handlers: ButlerVoiceClientHandlers
  private _sessionId = ''
  private _state: VoiceSessionState = 'pending'
  private _muted = false
  private _droppedAudioFrames = 0
  private closing = false
  private reconnecting = false
  private reconnectUsedForDrop = false
  private closeResolver: (() => void) | null = null
  private unbindSocket: (() => void) | null = null

  constructor(handlers: ButlerVoiceClientHandlers = {}) {
    this.handlers = handlers
  }

  get sessionId(): string {
    return this._sessionId
  }

  get state(): VoiceSessionState {
    return this._state
  }

  get muted(): boolean {
    return this._muted
  }

  get droppedAudioFrames(): number {
    return this._droppedAudioFrames
  }

  async connect(params: ButlerVoiceConnectParams): Promise<{ sessionId: string }> {
    this.wsUrl = toVoiceWsUrl(params.gatewayUrl)
    this.apiKey = params.apiKey
    this.wsFactory = params.wsFactory ?? defaultVoiceWsFactory
    this.closing = false
    this.reconnecting = false
    this.reconnectUsedForDrop = false
    this._state = 'pending'

    const protocols = buildVoiceSubprotocols(params.apiKey)
    const { socket, event: created } = await openVoiceSocketAndWait(
      this.wsFactory,
      this.wsUrl,
      protocols,
      (event): event is Extract<VoiceServerEvent, { type: 'session.created' }> =>
        event.type === 'session.created',
      CONFIGURE_TIMEOUT_MS,
      'Timed out waiting for voice session.created'
    )
    this.socket = socket
    if (created.protocol !== VOICE_PROTOCOL_VERSION) {
      socket.close(1000)
      throw new Error(`Unsupported voice gateway protocol version: ${created.protocol}`)
    }
    this._sessionId = created.session.id

    const updateEventId = nextEventId()
    const isDialogue = params.model.includes('dialogue')
    const updateEvent: VoiceClientEvent = {
      type: 'session.update',
      event_id: updateEventId,
      model: params.model,
      audio: params.audio ?? {
        input: { encoding: 's16le', rate: VOICE_INPUT_SAMPLE_RATE, channels: 1 },
        ...(isDialogue
          ? { output: { encoding: 's16le', rate: VOICE_OUTPUT_SAMPLE_RATE, channels: 1 } }
          : {})
      },
      ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
      ...(params.tools && params.tools.length > 0 ? { tools: [...params.tools] } : {}),
      ...(params.context && params.context.length > 0 ? { context: [...params.context] } : {}),
      ...(params.greeting !== undefined ? { greeting: params.greeting } : {}),
      ...(params.toolTimeoutMs !== undefined ? { toolTimeoutMs: params.toolTimeoutMs } : {}),
      ...(params.options ? { options: params.options } : {})
    }

    const updatedPromise = waitForVoiceServerEvent(
      socket,
      (event): event is Extract<VoiceServerEvent, { type: 'session.updated' }> =>
        event.type === 'session.updated' && event.event_id === updateEventId,
      CONFIGURE_TIMEOUT_MS,
      'Timed out waiting for voice session.updated'
    )
    this.sendEvent(updateEvent)
    const updated = await updatedPromise
    this.transitionState(updated.session.state)
    this.attachLiveSocket(socket)
    return { sessionId: this._sessionId }
  }

  /**
   * Resumes an existing voice gateway session inside the 30-second retention window
   * using subprotocol `["voice", "bearer.<key>", "resume.<sessionId>"]` (Desktop <-> Mobile handoff).
   */
  async resume(
    params: ButlerVoiceResumeParams
  ): Promise<{ sessionId: string; state: VoiceSessionState }> {
    this.wsUrl = toVoiceWsUrl(params.gatewayUrl)
    this.apiKey = params.apiKey
    this.wsFactory = params.wsFactory ?? defaultVoiceWsFactory
    this._sessionId = params.sessionId
    this.closing = false
    this.reconnecting = false
    this.reconnectUsedForDrop = false
    this._state = 'pending'

    const protocols = buildVoiceSubprotocols(params.apiKey, params.sessionId)
    const { socket, event: resumed } = await openVoiceSocketAndWait(
      this.wsFactory,
      this.wsUrl,
      protocols,
      (event): event is Extract<VoiceServerEvent, { type: 'session.resumed' }> =>
        event.type === 'session.resumed',
      CONFIGURE_TIMEOUT_MS,
      'Timed out waiting for voice session.resumed'
    )
    this.socket = socket
    this._sessionId = resumed.session.id || params.sessionId
    this.attachLiveSocket(socket)
    this.transitionState(resumed.session.state)
    this.handlers.onResumed?.(resumed.session.state)
    return { sessionId: this._sessionId, state: resumed.session.state }
  }

  /**
   * Detaches local socket WITHOUT sending `session.close` so the voice gateway keeps the
   * session alive for 30s for another device to take over via `resume.<sessionId>`.
   */
  suspendForHandoff(): void {
    this.closing = true
    this.unbindSocket?.()
    this.unbindSocket = null
    if (
      this.socket &&
      (this.socket.readyState === WS_OPEN || this.socket.readyState === WS_CONNECTING)
    ) {
      try {
        this.socket.close(4000, 'device_handoff')
      } catch {
        // ignore
      }
    }
    this.socket = null
    this.transitionState('closed')
  }

  sendAudio(pcmChunk: Uint8Array): void {
    if (this._muted || this.closing || this.reconnecting) {
      return
    }
    const socket = this.socket
    if (!socket || socket.readyState !== WS_OPEN) {
      return
    }
    if (pcmChunk.byteLength === 0 || pcmChunk.byteLength > MAX_CLIENT_FRAME_BYTES) {
      return
    }
    if (socket.bufferedAmount > MAX_BUFFERED_AUDIO_BYTES) {
      this._droppedAudioFrames += 1
      return
    }
    const payload =
      pcmChunk.buffer instanceof ArrayBuffer
        ? pcmChunk
        : new Uint8Array(
            pcmChunk.buffer.slice(pcmChunk.byteOffset, pcmChunk.byteOffset + pcmChunk.byteLength)
          )
    socket.send(payload)
  }

  setMuted(muted: boolean): void {
    if (this._muted === muted) {
      return
    }
    this._muted = muted
    if (!this.reconnecting && !this.closing && this.socket?.readyState === WS_OPEN) {
      this.sendEvent({
        type: 'input_audio_buffer.mute',
        event_id: nextEventId(),
        mute: muted
      })
    }
  }

  commitInput(): void {
    if (this.socket?.readyState === WS_OPEN && !this.closing) {
      this.sendEvent({ type: 'input_audio_buffer.commit', event_id: nextEventId() })
    }
  }

  interrupt(): void {
    if (this.socket?.readyState === WS_OPEN && !this.closing) {
      this.sendEvent({ type: 'response.cancel', event_id: nextEventId() })
    }
  }

  say(text: string): void {
    const clean = text.trim()
    if (!clean || this.closing || this.socket?.readyState !== WS_OPEN) {
      return
    }
    this.sendEvent({ type: 'speech.create', event_id: nextEventId(), text: clean })
  }

  inject(text: string): void {
    const clean = text.trim()
    if (!clean || this.closing || this.socket?.readyState !== WS_OPEN) {
      return
    }
    this.sendEvent({
      type: 'context.inject',
      event_id: nextEventId(),
      text: clean,
      role: 'user'
    })
  }

  sendToolResult(callId: string, output: string): void {
    if (this.closing || this.socket?.readyState !== WS_OPEN) {
      return
    }
    this.sendEvent({
      type: 'tool.result',
      event_id: nextEventId(),
      call_id: callId,
      output
    })
  }

  async close(): Promise<void> {
    if (this.closing) {
      return
    }
    this.closing = true
    const socket = this.socket
    if (!socket || socket.readyState !== WS_OPEN) {
      this.finishClosed('client_close')
      return
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.closeResolver = null
        try {
          socket.close(1000)
        } catch {
          // ignore
        }
        this.finishClosed('client_close')
        resolve()
      }, CLOSE_TIMEOUT_MS)
      this.closeResolver = () => {
        clearTimeout(timer)
        this.closeResolver = null
        resolve()
      }
      try {
        this.sendEvent({ type: 'session.close', event_id: nextEventId() })
      } catch {
        clearTimeout(timer)
        this.closeResolver = null
        this.finishClosed('client_close')
        resolve()
      }
    })
  }

  private sendEvent(event: VoiceClientEvent): void {
    const socket = this.socket
    if (!socket || socket.readyState !== WS_OPEN) {
      throw new Error('Voice WebSocket is not open')
    }
    socket.send(JSON.stringify(event))
  }

  private transitionState(next: VoiceSessionState): void {
    if (this._state === next) {
      return
    }
    const previous = this._state
    this._state = next
    this.handlers.onStateChange?.(next, previous)
  }

  private attachLiveSocket(socket: VoiceWsLike): void {
    this.unbindSocket?.()
    const onMessage = (rawEvent: unknown): void => {
      const data = readWsEventData(rawEvent)
      if (typeof data === 'string') {
        this.handleTextFrame(data)
      } else if (data instanceof ArrayBuffer) {
        if (this._state === 'tool_pending') {
          this.transitionState('speaking')
        }
        this.handlers.onAudioChunk?.(new Uint8Array(data))
      } else if (ArrayBuffer.isView(data)) {
        if (this._state === 'tool_pending') {
          this.transitionState('speaking')
        }
        this.handlers.onAudioChunk?.(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      }
    }
    const onClose = (rawEvent: unknown): void => {
      const { code, wasClean } = readWsCloseInfo(rawEvent)
      if (
        !this.closing &&
        !wasClean &&
        code === 1006 &&
        this._sessionId &&
        !this.reconnectUsedForDrop
      ) {
        this.reconnectUsedForDrop = true
        void this.attemptResume()
        return
      }
      this.finishClosed(null)
    }
    socket.addEventListener('message', onMessage)
    socket.addEventListener('close', onClose)
    this.unbindSocket = () => {
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('close', onClose)
    }
  }

  private async attemptResume(): Promise<void> {
    this.reconnecting = true
    this.unbindSocket?.()
    this.unbindSocket = null
    this.socket = null
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS))
    if (this.closing) {
      this.reconnecting = false
      this.finishClosed('client_close')
      return
    }
    try {
      const protocols = buildVoiceSubprotocols(this.apiKey, this._sessionId)
      const { socket, event: resumed } = await openVoiceSocketAndWait(
        this.wsFactory,
        this.wsUrl,
        protocols,
        (event): event is Extract<VoiceServerEvent, { type: 'session.resumed' }> =>
          event.type === 'session.resumed',
        CONFIGURE_TIMEOUT_MS,
        'Timed out waiting for voice session.resumed'
      )
      if (this.closing) {
        this.reconnecting = false
        try {
          socket.close(1000)
        } catch {
          // ignore
        }
        this.finishClosed('client_close')
        return
      }
      this.socket = socket
      this.reconnecting = false
      this.reconnectUsedForDrop = false
      this.attachLiveSocket(socket)
      this.sendEvent({
        type: 'input_audio_buffer.mute',
        event_id: nextEventId(),
        mute: this._muted
      })
      this.transitionState(resumed.session.state)
      this.handlers.onResumed?.(resumed.session.state)
    } catch {
      this.reconnecting = false
      this.finishClosed(null)
    }
  }

  private handleTextFrame(raw: string): void {
    const event = parseVoiceServerEvent(raw)
    if (!event) {
      return
    }
    dispatchVoiceServerEvent(event, this.handlers, {
      getState: () => this._state,
      transitionState: (next) => this.transitionState(next),
      closeSocketAndFinish: (reason) => {
        if (isSocketOpen(this.socket)) {
          try {
            this.socket.close(1000)
          } catch {
            // ignore
          }
        }
        this.finishClosed(reason)
      }
    })
  }

  private finishClosed(reason: string | null): void {
    this.unbindSocket?.()
    this.unbindSocket = null
    if (
      this.socket &&
      (this.socket.readyState === WS_OPEN || this.socket.readyState === WS_CONNECTING)
    ) {
      try {
        this.socket.close(1000)
      } catch {
        // ignore
      }
    }
    this.socket = null
    const wasClosed = this._state === 'closed'
    this.transitionState('closed')
    this.closeResolver?.()
    if (!wasClosed) {
      this.handlers.onClosed?.(reason)
    }
  }
}
