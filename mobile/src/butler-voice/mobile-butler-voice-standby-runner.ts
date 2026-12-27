import {
  addExpoTwoWayAudioEventListener,
  initialize,
  requestMicrophonePermissionsAsync,
  setAllowBackgroundCall,
  tearDown,
  toggleRecording
} from '@orca/expo-two-way-audio'
import {
  ButlerVoiceWsClient,
  VOICE_ASR_MODEL_ID,
  VOICE_INPUT_SAMPLE_RATE,
  type ButlerVoiceClientSessionAuth,
  type TimedHandsFreeStandby
} from '../../../src/packages/butler-voice/src'
import { butlerVoiceAuthRead, runButlerVoiceOp } from './mobile-butler-voice-operations'
import type { MobileRpcClientLike } from './mobile-butler-voice-ws-handlers'

const WAKE_VERIFY_BURST_MS = 3_600
const PRE_ROLL_FRAME_LIMIT = 15

/**
 * Connects TimedHandsFreeStandby (30 / 60 min) to real 16kHz PCM microphone frames from
 * `@orca/expo-two-way-audio`. Local RMS energy/VAD stays completely offline during quiet periods;
 * only when 3 consecutive speech frames exceed the RMS threshold does it open a short bounded
 * `doubao-asr-realtime-2.0` wake-phrase verification burst and call `standby.checkWakePhrase()`.
 */
export class MobileStandbyAudioRunner {
  private micSub: { remove: () => void } | null = null
  private preRoll: Uint8Array[] = []
  private verifyClient: ButlerVoiceWsClient | null = null
  private verifyTimer: ReturnType<typeof setTimeout> | null = null
  private verifying = false
  private running = false

  constructor(
    private readonly standby: TimedHandsFreeStandby,
    private readonly getRpcClient: () => MobileRpcClientLike | null
  ) {}

  async start(): Promise<void> {
    if (this.running) {
      return
    }
    const perm = await requestMicrophonePermissionsAsync()
    if (!perm.granted) {
      throw new Error('Microphone permission is required for timed hands-free standby')
    }
    const ok = await initialize()
    if (!ok) {
      throw new Error('Could not initialize mobile microphone for hands-free standby')
    }
    setAllowBackgroundCall(true)
    this.running = true
    this.preRoll = []
    this.micSub = addExpoTwoWayAudioEventListener('onMicrophoneData', (event) => {
      if (!this.running || !event.data || event.data.byteLength === 0) {
        return
      }
      const frame = new Uint8Array(event.data)
      this.preRoll.push(frame)
      if (this.preRoll.length > PRE_ROLL_FRAME_LIMIT) {
        this.preRoll.shift()
      }
      if (this.verifying && this.verifyClient && this.verifyClient.state !== 'closed') {
        this.verifyClient.sendAudio(frame)
        return
      }
      if (this.standby.feedPcm16Frame(frame)) {
        void this.openWakeVerifyBurst()
      }
    })
    const started = toggleRecording(true)
    if (!started) {
      this.stop()
      throw new Error('Could not open microphone for hands-free standby')
    }
  }

  stop(): void {
    this.running = false
    this.preRoll = []
    this.closeWakeVerifyBurst()
    this.micSub?.remove()
    this.micSub = null
    try {
      setAllowBackgroundCall(false)
      toggleRecording(false)
      tearDown()
    } catch {
      // ignore teardown errors
    }
  }

  private async openWakeVerifyBurst(): Promise<void> {
    if (this.verifying || !this.running) {
      return
    }
    const rpcClient = this.getRpcClient()
    if (!rpcClient) {
      return
    }
    this.verifying = true
    try {
      const rawAuth = await runButlerVoiceOp(butlerVoiceAuthRead, rpcClient, undefined)
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: butlerVoice.getClientSessionAuth returns ButlerVoiceClientSessionAuth.
      const auth = rawAuth as ButlerVoiceClientSessionAuth
      if (!this.running) {
        this.verifying = false
        return
      }
      const wakeKeywords = this.standby.getState().wakePhrases
      const client = new ButlerVoiceWsClient({
        onTranscriptDelta: (_id, text) => {
          if (this.standby.checkWakePhrase(text)) {
            this.closeWakeVerifyBurst()
          }
        },
        onTranscriptCompleted: (_id, text) => {
          if (this.standby.checkWakePhrase(text)) {
            this.closeWakeVerifyBurst()
          }
        },
        onClosed: () => {
          this.verifying = false
        }
      })
      this.verifyClient = client
      await client.connect({
        gatewayUrl: auth.gatewayUrl,
        apiKey: auth.apiKey,
        model: VOICE_ASR_MODEL_ID,
        audio: { input: { encoding: 's16le', rate: VOICE_INPUT_SAMPLE_RATE, channels: 1 } },
        options: { silenceDurationMs: 700, keywords: wakeKeywords }
      })
      for (const buffered of this.preRoll) {
        client.sendAudio(buffered)
      }
      this.verifyTimer = setTimeout(() => {
        this.closeWakeVerifyBurst()
      }, WAKE_VERIFY_BURST_MS)
    } catch {
      this.closeWakeVerifyBurst()
    }
  }

  private closeWakeVerifyBurst(): void {
    if (this.verifyTimer !== null) {
      clearTimeout(this.verifyTimer)
      this.verifyTimer = null
    }
    const client = this.verifyClient
    this.verifyClient = null
    this.verifying = false
    if (client) {
      void client.close().catch(() => undefined)
    }
  }
}
