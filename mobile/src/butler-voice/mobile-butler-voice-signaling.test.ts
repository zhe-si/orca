import { describe, expect, it, vi } from 'vitest'
import {
  extractSignalingHostLabel,
  mergeSignalingCandidates,
  parseNativeIncomingCall,
  waitForMobileRpcConnected
} from './mobile-butler-voice-signaling-protocol'
import type { MobileRpcClientLike } from './mobile-butler-voice-ws-handlers'

describe('mobile-butler-voice-signaling helpers', () => {
  it('merges primaryUrl, fallbackUrls, legacy fallbackUrl, and paired host IP without duplicates', () => {
    const merged = mergeSignalingCandidates(
      {
        primaryUrl: 'ws://10.66.66.2:54321/v1/butler-voice/signaling',
        fallbackUrl: 'ws://192.168.1.28:54321/v1/butler-voice/signaling',
        fallbackUrls: [
          'ws://192.168.1.28:54321/v1/butler-voice/signaling',
          'ws://10.66.66.2:54321/v1/butler-voice/signaling'
        ],
        authHeader: 'Bearer secret',
        port: 54321
      },
      'ws://192.168.1.99:48000'
    )

    expect(merged.primaryUrl).toBe('ws://10.66.66.2:54321/v1/butler-voice/signaling')
    expect(merged.fallbackUrls).toEqual([
      'ws://192.168.1.28:54321/v1/butler-voice/signaling',
      'ws://192.168.1.99:54321/v1/butler-voice/signaling'
    ])
    expect(merged.fallbackUrl).toBe('ws://192.168.1.28:54321/v1/butler-voice/signaling')
    expect(extractSignalingHostLabel(merged.primaryUrl)).toBe('10.66.66.2')
  })

  it('parses native incoming call payloads including targetJson, greeting, and answered flag', () => {
    const parsed = parseNativeIncomingCall({
      callId: 'ring_native_1',
      callerName: 'Orca 秘书总机',
      headline: '发布确认',
      greeting: '老板，构建全绿了。',
      ringTimeoutMs: 25_000,
      targetJson: JSON.stringify({ sessionId: 'sess_9', worktreeId: 'wt_1' }),
      answered: true,
      createdAtMs: 1_700_000_000_000
    })

    expect(parsed).not.toBeNull()
    expect(parsed!.answered).toBe(true)
    expect(parsed!.call.callId).toBe('ring_native_1')
    expect(parsed!.call.greeting).toBe('老板，构建全绿了。')
    expect(parsed!.call.target.sessionId).toBe('sess_9')
    expect(parsed!.call.target.worktreeId).toBe('wt_1')
  })

  it('nudges foreground reconnect and waits until RPC connects or times out cleanly', async () => {
    let state: 'reconnecting' | 'connected' = 'reconnecting'
    let listener: ((next: 'reconnecting' | 'connected') => void) | null = null
    const notifyForeground = vi.fn(() => {
      setTimeout(() => {
        state = 'connected'
        listener?.('connected')
      }, 10)
    })
    const client: MobileRpcClientLike = {
      sendRequest: vi.fn(),
      subscribe: vi.fn(() => () => undefined),
      getState: () => state,
      notifyForeground,
      onStateChange: (cb) => {
        listener = cb
        return () => {
          listener = null
        }
      }
    }

    const ready = await waitForMobileRpcConnected(client, 500)
    expect(ready).toBe(true)
    expect(notifyForeground).toHaveBeenCalledWith('app-resume')

    // Timeout case returns false cleanly instead of hanging.
    const deadClient: MobileRpcClientLike = {
      sendRequest: vi.fn(),
      subscribe: vi.fn(() => () => undefined),
      getState: () => 'reconnecting',
      notifyForeground: vi.fn(),
      onStateChange: () => () => undefined
    }
    const timedOut = await waitForMobileRpcConnected(deadClient, 25)
    expect(timedOut).toBe(false)
  })
})
