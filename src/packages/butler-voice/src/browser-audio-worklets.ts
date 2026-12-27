import { VOICE_INPUT_SAMPLE_RATE, VOICE_OUTPUT_SAMPLE_RATE } from './voice-protocol'

const RECORDER_PROCESSOR = 'butler-voice-recorder'
const PLAYER_PROCESSOR = 'butler-voice-player'

const RECORDER_WORKLET_SOURCE = String.raw`
var DEFAULT_SAMPLE_RATE = 16000;
var DEFAULT_CHUNK_FRAME_COUNT = 320;
function clampSample(v) { return v > 1 ? 1 : (v < -1 ? -1 : v); }
function floatToPcm16Byte(v, out, off) {
  var s = clampSample(v);
  var iv = Math.round(s < 0 ? s * 0x8000 : s * 0x7fff);
  out[off] = iv & 0xff;
  out[off + 1] = (iv >> 8) & 0xff;
}
class ButlerRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.isRecording = false;
    this.shouldContinue = true;
    this.chunkFrameCount = DEFAULT_CHUNK_FRAME_COUNT;
    this.buffer = new Float32Array(this.chunkFrameCount);
    this.bufferOffset = 0;
    this.port.onmessage = (ev) => {
      var msg = ev.data || {};
      if (msg.type === 'config') {
        this.chunkFrameCount = msg.chunkFrameCount || DEFAULT_CHUNK_FRAME_COUNT;
        this.buffer = new Float32Array(this.chunkFrameCount);
        this.bufferOffset = 0;
      } else if (msg.type === 'start') {
        this.isRecording = true;
        this.shouldContinue = true;
      } else if (msg.type === 'pause') {
        this.isRecording = false;
      } else if (msg.type === 'stop') {
        this.isRecording = false;
        this.shouldContinue = false;
        this.bufferOffset = 0;
      }
    };
  }
  process(inputs) {
    if (this.isRecording && inputs && inputs[0] && inputs[0][0]) {
      var ch = inputs[0][0];
      for (var i = 0; i < ch.length; i += 1) {
        this.buffer[this.bufferOffset++] = ch[i];
        if (this.bufferOffset === this.chunkFrameCount) {
          var bytes = new Uint8Array(this.chunkFrameCount * 2);
          for (var j = 0; j < this.chunkFrameCount; j += 1) {
            floatToPcm16Byte(this.buffer[j], bytes, j * 2);
          }
          this.port.postMessage({ type: 'data', data: bytes });
          this.bufferOffset = 0;
        }
      }
    }
    return this.shouldContinue;
  }
}
registerProcessor('${RECORDER_PROCESSOR}', ButlerRecorderProcessor);
`

const PLAYER_WORKLET_SOURCE = String.raw`
var MAX_BUFFER_SAMPLES = 2880000;
class ButlerStreamBuffer {
  constructor() { this.chunks = []; this.head = 0; this.offset = 0; this.size = 0; }
  write(input) {
    if (!input || !input.length) return;
    this.chunks.push(new Float32Array(input));
    this.size += input.length;
    while (this.size > MAX_BUFFER_SAMPLES && this.head < this.chunks.length) {
      var oldest = this.chunks[this.head];
      this.size -= oldest.length - this.offset;
      this.head += 1;
      this.offset = 0;
    }
    this.compact();
  }
  read(output) {
    var written = 0;
    while (written < output.length && this.head < this.chunks.length) {
      var chunk = this.chunks[this.head];
      var avail = chunk.length - this.offset;
      var count = Math.min(output.length - written, avail);
      output.set(chunk.subarray(this.offset, this.offset + count), written);
      written += count;
      this.offset += count;
      if (this.offset >= chunk.length) { this.head += 1; this.offset = 0; }
    }
    this.size -= written;
    this.compact();
    return written;
  }
  compact() {
    if (this.head >= this.chunks.length) { this.chunks.length = 0; this.head = 0; }
    else if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }
  clear() { this.chunks.length = 0; this.head = 0; this.offset = 0; this.size = 0; }
}
class ButlerPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.epoch = 0;
    this.playRequested = false;
    this.playing = false;
    this.ended = false;
    this.drained = false;
    this.shouldContinue = true;
    this.framesRead = 0;
    this.buffer = new ButlerStreamBuffer();
    this.port.onmessage = (ev) => {
      var m = ev.data || {};
      if (typeof m.epoch === 'number' && m.epoch !== this.epoch) {
        this.epoch = m.epoch;
        this.setPlaying(false);
        this.buffer.clear();
        this.framesRead = 0;
        this.ended = false;
        this.drained = false;
      }
      if (m.type === 'play') this.playRequested = true;
      else if (m.type === 'write') { this.buffer.write(m.pcm); this.ended = false; this.drained = false; }
      else if (m.type === 'end') { this.ended = true; this.drained = false; }
      else if (m.type === 'clear') {
        this.setPlaying(false); this.buffer.clear(); this.framesRead = 0; this.ended = false; this.drained = false;
      } else if (m.type === 'destroy') {
        this.setPlaying(false); this.buffer.clear(); this.playRequested = false; this.shouldContinue = false;
      }
    };
  }
  setPlaying(p) {
    if (this.playing === p) return;
    this.playing = p;
    this.port.postMessage({ type: 'playing', epoch: this.epoch, playing: p });
  }
  process(_inputs, outputs) {
    var out = outputs[0];
    if (!out || !out.length) return this.shouldContinue;
    out.forEach((ch) => ch.fill(0));
    if (!this.playRequested) return this.shouldContinue;
    var read = this.buffer.read(out[0]);
    if (read > 0) {
      this.setPlaying(true);
      for (var i = 1; i < out.length; i += 1) out[i].set(out[0]);
      this.framesRead += read;
      this.port.postMessage({ type: 'time', epoch: this.epoch, framesRead: this.framesRead });
    } else {
      this.setPlaying(false);
    }
    if (this.ended && this.buffer.size === 0 && !this.drained) {
      this.drained = true;
      this.port.postMessage({ type: 'drain', epoch: this.epoch });
    }
    return this.shouldContinue;
  }
}
registerProcessor('${PLAYER_PROCESSOR}', ButlerPlayerProcessor);
`

function pcmS16LeToFloat32(bytes: Uint8Array): Float32Array {
  const sampleCount = Math.floor(bytes.byteLength / 2)
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2)
  const out = new Float32Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768
  }
  return out
}

export type BrowserAudioCallbacks = {
  onMicChunk: (pcm16Le: Uint8Array) => void
  onPlayedSamples: (samples: number) => void
  onDrained: () => void
}

/** Browser/Electron AudioWorklet full-duplex audio pipeline (16kHz mic + 24kHz speaker with 3A). */
export class BrowserVoiceAudioPipeline {
  private inputCtx: AudioContext | null = null
  private outputCtx: AudioContext | null = null
  private stream: MediaStream | null = null
  private recorderNode: AudioWorkletNode | null = null
  private recorderSink: GainNode | null = null
  private playerNode: AudioWorkletNode | null = null
  private recorderUrl: string | null = null
  private playerUrl: string | null = null
  private epoch = 0
  private _playedSamples = 0
  private residualByte: number | null = null

  get playedSamples(): number {
    return this._playedSamples
  }

  /** Must be called inside a user gesture so AudioContext resumes cleanly. */
  async start(
    callbacks: BrowserAudioCallbacks,
    options?: { inputDeviceId?: string | null }
  ): Promise<void> {
    if (typeof AudioContext === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Browser audio capture or playback is unavailable')
    }
    try {
      const outputCtx = new AudioContext({ sampleRate: VOICE_OUTPUT_SAMPLE_RATE })
      this.outputCtx = outputCtx
      const playerBlob = new Blob([PLAYER_WORKLET_SOURCE], { type: 'application/javascript' })
      this.playerUrl = URL.createObjectURL(playerBlob)
      await outputCtx.audioWorklet.addModule(this.playerUrl)
      const playerNode = new AudioWorkletNode(outputCtx, PLAYER_PROCESSOR)
      playerNode.connect(outputCtx.destination)
      playerNode.port.onmessage = (
        ev: MessageEvent<{ type?: string; epoch?: number; framesRead?: number }>
      ) => {
        const msg = ev.data
        if (!msg || msg.epoch !== this.epoch) {
          return
        }
        if (msg.type === 'time' && typeof msg.framesRead === 'number') {
          this._playedSamples = msg.framesRead
          callbacks.onPlayedSamples(msg.framesRead)
        } else if (msg.type === 'drain') {
          callbacks.onDrained()
        }
      }
      this.playerNode = playerNode
      if (outputCtx.state === 'suspended') {
        await outputCtx.resume()
      }

      const audioConstraint: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        ...(options?.inputDeviceId ? { deviceId: { exact: options.inputDeviceId } } : {})
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint })
      this.stream = stream

      const inputCtx = new AudioContext({ sampleRate: VOICE_INPUT_SAMPLE_RATE })
      this.inputCtx = inputCtx
      const recorderBlob = new Blob([RECORDER_WORKLET_SOURCE], { type: 'application/javascript' })
      this.recorderUrl = URL.createObjectURL(recorderBlob)
      await inputCtx.audioWorklet.addModule(this.recorderUrl)
      const recorderNode = new AudioWorkletNode(inputCtx, RECORDER_PROCESSOR)
      recorderNode.port.onmessage = (ev: MessageEvent<{ type?: string; data?: Uint8Array }>) => {
        if (ev.data?.type === 'data' && ev.data.data instanceof Uint8Array) {
          callbacks.onMicChunk(ev.data.data)
        }
      }
      const source = inputCtx.createMediaStreamSource(stream)
      const silentSink = inputCtx.createGain()
      silentSink.gain.value = 0
      source.connect(recorderNode)
      recorderNode.connect(silentSink)
      silentSink.connect(inputCtx.destination)
      recorderNode.port.postMessage({ type: 'config', chunkFrameCount: 320 })
      recorderNode.port.postMessage({ type: 'start' })
      this.recorderNode = recorderNode
      this.recorderSink = silentSink
      if (inputCtx.state === 'suspended') {
        await inputCtx.resume()
      }
    } catch (error) {
      await this.stop().catch(() => undefined)
      throw error
    }
  }

  beginResponse(): void {
    this.epoch += 1
    this._playedSamples = 0
    this.residualByte = null
    this.playerNode?.port.postMessage({ type: 'play', epoch: this.epoch })
  }

  writeAudio(chunk: Uint8Array): void {
    if (!this.playerNode || chunk.byteLength === 0) {
      return
    }
    let bytes = chunk
    if (this.residualByte !== null) {
      const merged = new Uint8Array(chunk.byteLength + 1)
      merged[0] = this.residualByte
      merged.set(chunk, 1)
      this.residualByte = null
      bytes = merged
    }
    if (bytes.byteLength % 2 === 1) {
      this.residualByte = bytes[bytes.byteLength - 1]
      bytes = bytes.subarray(0, bytes.byteLength - 1)
    }
    if (bytes.byteLength === 0) {
      return
    }
    const pcm = pcmS16LeToFloat32(bytes)
    this.playerNode.port.postMessage({ type: 'write', epoch: this.epoch, pcm }, [pcm.buffer])
  }

  endResponse(): void {
    this.playerNode?.port.postMessage({ type: 'end', epoch: this.epoch })
  }

  cancelResponse(): void {
    this.epoch += 1
    this.residualByte = null
    this.playerNode?.port.postMessage({ type: 'clear', epoch: this.epoch })
  }

  setMicPaused(paused: boolean): void {
    this.recorderNode?.port.postMessage({ type: paused ? 'pause' : 'start' })
  }

  async stop(): Promise<void> {
    this.recorderNode?.port.postMessage({ type: 'stop' })
    this.recorderNode?.disconnect()
    this.recorderNode = null
    this.recorderSink?.disconnect()
    this.recorderSink = null
    this.playerNode?.port.postMessage({ type: 'destroy' })
    this.playerNode?.disconnect()
    this.playerNode = null
    for (const track of this.stream?.getTracks() ?? []) {
      track.stop()
    }
    this.stream = null
    if (this.recorderUrl) {
      URL.revokeObjectURL(this.recorderUrl)
      this.recorderUrl = null
    }
    if (this.playerUrl) {
      URL.revokeObjectURL(this.playerUrl)
      this.playerUrl = null
    }
    await Promise.allSettled([this.inputCtx?.close(), this.outputCtx?.close()])
    this.inputCtx = null
    this.outputCtx = null
  }
}
