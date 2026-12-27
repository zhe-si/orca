import {
  addExpoTwoWayAudioEventListener,
  flushPlayback,
  getPlayedSamples,
  initialize,
  playPcmChunk,
  requestMicrophonePermissionsAsync,
  setAllowBackgroundCall,
  tearDown,
  toggleRecording
} from '@orca/expo-two-way-audio'

export type MobileVoiceAudioBridge = {
  start(onMicChunk: (pcm16Le: Uint8Array) => void): Promise<void>
  playChunk(pcm24kLe: Uint8Array): void
  flush(): void
  playedSamples(): number
  setMuted(muted: boolean): void
  stop(): void
}

/**
 * Full-duplex mobile PCM bridge built on `@orca/expo-two-way-audio`:
 * - 16kHz mono s16le capture with hardware AEC/NS (`AudioRecord` / `AVAudioEngine`)
 * - 24kHz mono s16le playback (`AudioTrack` / `AVAudioPlayerNode`)
 * - Enables `allowBackgroundCall` so switching apps does not tear down an active voice call.
 */
export function createMobileVoiceAudioBridge(): MobileVoiceAudioBridge {
  let micSub: { remove: () => void } | null = null
  let running = false

  return {
    async start(onMicChunk) {
      const permission = await requestMicrophonePermissionsAsync()
      if (!permission.granted) {
        throw new Error('Microphone permission is required for voice secretary calls')
      }
      const ok = await initialize()
      if (!ok) {
        throw new Error('Could not initialize mobile two-way audio engine')
      }
      setAllowBackgroundCall(true)
      micSub = addExpoTwoWayAudioEventListener('onMicrophoneData', (event) => {
        if (event.data && event.data.byteLength > 0) {
          onMicChunk(event.data)
        }
      })
      const started = toggleRecording(true)
      if (!started) {
        micSub?.remove()
        micSub = null
        setAllowBackgroundCall(false)
        throw new Error('Could not start mobile microphone capture')
      }
      running = true
    },

    playChunk(pcm24kLe) {
      if (running && pcm24kLe.byteLength > 0) {
        playPcmChunk(pcm24kLe)
      }
    },

    flush() {
      flushPlayback()
    },

    playedSamples() {
      return getPlayedSamples()
    },

    setMuted(muted) {
      if (!running) {
        return
      }
      toggleRecording(!muted)
    },

    stop() {
      running = false
      micSub?.remove()
      micSub = null
      try {
        flushPlayback()
        setAllowBackgroundCall(false)
        toggleRecording(false)
        tearDown()
      } catch {
        // Native audio teardown should never prevent call wrap-up.
      }
    }
  }
}
