import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildCallSummary,
  ButlerVoiceWsClient,
  CallHangupController,
  IdleSpeechGate,
  matchesLocalEndPhrase,
  normalizeVoiceGatewayUrl,
  SILENCE_CHECK_PROMPT,
  TimedHandsFreeStandby,
  VOICE_PROTOCOL_VERSION,
  type VoiceWsLike
} from './index'

class HandoffFakeSocket implements VoiceWsLike {
  readyState = 0
  bufferedAmount = 0
  binaryType = 'arraybuffer'
  readonly sentText: string[] = []
  readonly closeCalls: { code?: number; reason?: string }[] = []
  readonly protocols: string[]
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor(_url: string, protocols: string[]) {
    this.protocols = protocols
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) {
      listener(event)
    }
  }

  open(): void {
    this.readyState = 1
    this.emit('open')
  }

  pushJson(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) })
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data === 'string') {
      this.sentText.push(data)
    }
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason })
    this.readyState = 3
    this.emit('close', { code: code ?? 1000, reason: reason ?? '', wasClean: true })
  }
}

function makePcmFrame(amplitude: number, samples = 320): Uint8Array {
  const buf = new ArrayBuffer(samples * 2)
  const view = new DataView(buf)
  for (let i = 0; i < samples; i += 1) {
    view.setInt16(i * 2, amplitude, true)
  }
  return new Uint8Array(buf)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('four-way natural hangup controller', () => {
  it('detects local hard-rule end phrases without false positives on ordinary speech', () => {
    expect(matchesLocalEndPhrase('结束通话')).toBe(true)
    expect(matchesLocalEndPhrase('好了，挂断电话吧')).toBe(true)
    expect(matchesLocalEndPhrase('行，先挂了吧')).toBe(true)
    expect(matchesLocalEndPhrase('Please hang up now')).toBe(true)
    expect(matchesLocalEndPhrase('帮我看一下刚才那个 PR 合并没有')).toBe(false)
    expect(matchesLocalEndPhrase('把那个任务挂到明天再做')).toBe(false)
  })

  it('supports semantic end_voice_call drain, headset disconnect, local phrase, and 90s+15s silence timeout', async () => {
    vi.useFakeTimers()

    // 1. Semantic tool ignores stale drains before farewell starts, then hangs up after farewell drains
    const hangupReasons: string[] = []
    const c1 = new CallHangupController({
      onSilenceCheck: () => undefined,
      onHangup: (reason) => hangupReasons.push(reason)
    })
    c1.start()
    c1.requestEndAfterDrain()
    c1.onAudioDrained()
    expect(hangupReasons).toEqual([])
    c1.noteAssistantActivity()
    c1.onAudioDrained()
    expect(hangupReasons).toEqual(['semantic_tool'])
    c1.dispose()

    // 2. Physical headset disconnect hangs up immediately
    const c2 = new CallHangupController({
      onSilenceCheck: () => undefined,
      onHangup: (reason) => hangupReasons.push(reason)
    })
    c2.start()
    c2.triggerHeadsetDisconnect()
    expect(hangupReasons).toEqual(['semantic_tool', 'headset_button'])
    c2.dispose()

    // 3. Local hard-rule end phrase triggers immediate hangup
    const c3 = new CallHangupController({
      onSilenceCheck: () => undefined,
      onHangup: (reason) => hangupReasons.push(reason)
    })
    c3.start()
    expect(c3.checkUserUtterance('结束通话')).toBe(true)
    expect(hangupReasons).toEqual(['semantic_tool', 'headset_button', 'local_phrase'])
    c3.dispose()

    // 4. Silence timeout: 90s soft prompt -> user reply resets -> next 90s + 15s hangs up
    const prompts: string[] = []
    const c4 = new CallHangupController({
      silenceTimeoutMs: 90_000,
      silenceConfirmMs: 15_000,
      onSilenceCheck: (prompt) => prompts.push(prompt),
      onHangup: (reason) => hangupReasons.push(reason)
    })
    c4.start()
    await vi.advanceTimersByTimeAsync(90_000)
    expect(prompts).toEqual([SILENCE_CHECK_PROMPT])

    // Boss speaks back within 15s -> cancels hangup and resets 90s timer
    await vi.advanceTimersByTimeAsync(5_000)
    c4.noteUserActivity()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(hangupReasons).toHaveLength(3)

    // Now stays quiet for full 90s + 15s -> triggers silence_timeout
    await vi.advanceTimersByTimeAsync(70_000)
    expect(prompts).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(hangupReasons[3]).toBe('silence_timeout')
    c4.dispose()
  })
})

describe('desktop <-> mobile WS handoff via suspendForHandoff and resume.<sessionId>', () => {
  it('suspends source socket without sending session.close and resumes session on target device', async () => {
    const sockets: HandoffFakeSocket[] = []
    const wsFactory = (url: string, protocols: string[]) => {
      const ws = new HandoffFakeSocket(url, protocols)
      sockets.push(ws)
      return ws
    }

    const desktopClient = new ButlerVoiceWsClient({})
    const connectPromise = desktopClient.connect({
      gatewayUrl: 'https://voice.example.test',
      apiKey: 'secret-key',
      model: 'doubao-realtime',
      instructions: 'sys',
      wsFactory
    })
    sockets[0].open()
    await Promise.resolve()
    sockets[0].pushJson({
      type: 'session.created',
      protocol: VOICE_PROTOCOL_VERSION,
      session: { id: 'sess_handoff_1', state: 'pending' }
    })
    await Promise.resolve()
    const parsedUpdate: unknown = JSON.parse(sockets[0].sentText[0])
    const updateEventId =
      typeof parsedUpdate === 'object' &&
      parsedUpdate !== null &&
      'event_id' in parsedUpdate &&
      typeof parsedUpdate.event_id === 'string'
        ? parsedUpdate.event_id
        : ''
    sockets[0].pushJson({
      type: 'session.updated',
      event_id: updateEventId,
      session: { id: 'sess_handoff_1', state: 'listening' }
    })
    await connectPromise

    // Suspend for handoff: closes with 4000 and MUST NOT emit session.close
    desktopClient.suspendForHandoff()
    expect(sockets[0].sentText.some((line) => line.includes('session.close'))).toBe(false)
    expect(sockets[0].closeCalls[0]?.code).toBe(4000)

    // Target phone resumes via resume.<sessionId> subprotocol
    const mobileClient = new ButlerVoiceWsClient({})
    const resumePromise = mobileClient.resume({
      gatewayUrl: 'https://voice.example.test',
      apiKey: 'secret-key',
      sessionId: 'sess_handoff_1',
      wsFactory
    })
    expect(sockets[1].protocols).toEqual(['voice', 'bearer.secret-key', 'resume.sess_handoff_1'])
    sockets[1].open()
    await Promise.resolve()
    sockets[1].pushJson({
      type: 'session.resumed',
      protocol: VOICE_PROTOCOL_VERSION,
      session: { id: 'sess_handoff_1', state: 'listening' }
    })
    const resumed = await resumePromise
    expect(resumed.sessionId).toBe('sess_handoff_1')
    expect(mobileClient.state).toBe('listening')
  })
})

describe('TimedHandsFreeStandby (30 / 60 min explicit mobile standby)', () => {
  it('auto-expires and releases microphone after configured duration', async () => {
    vi.useFakeTimers()
    const released = vi.fn()
    const standby = new TimedHandsFreeStandby({
      onStateChange: () => undefined,
      onWakeTriggered: () => undefined,
      onReleaseMic: released
    })

    standby.start(30)
    expect(standby.getState().active).toBe(true)
    expect(standby.getState().durationMinutes).toBe(30)

    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(standby.getState().active).toBe(false)
    expect(standby.getState().lastReason).toBe('expired')
    expect(released).toHaveBeenCalledTimes(1)
  })

  it('immediately releases microphone when headset is removed', () => {
    const released = vi.fn()
    const standby = new TimedHandsFreeStandby({
      onStateChange: () => undefined,
      onWakeTriggered: () => undefined,
      onReleaseMic: released
    })

    standby.start(60)
    standby.onHeadsetRemoved()
    expect(standby.getState().active).toBe(false)
    expect(standby.getState().lastReason).toBe('headset_removed')
    expect(released).toHaveBeenCalledTimes(1)
  })

  it('gates silence via RMS energy and wakes cleanly on wake phrase', () => {
    const woke = vi.fn()
    const standby = new TimedHandsFreeStandby({
      onStateChange: () => undefined,
      onWakeTriggered: woke,
      onReleaseMic: () => undefined
    })

    standby.start(30)
    expect(standby.feedPcm16Frame(makePcmFrame(10))).toBe(false)
    expect(standby.feedPcm16Frame(makePcmFrame(10))).toBe(false)
    expect(standby.feedPcm16Frame(makePcmFrame(10))).toBe(false)

    expect(standby.feedPcm16Frame(makePcmFrame(4000))).toBe(false)
    expect(standby.feedPcm16Frame(makePcmFrame(4000))).toBe(false)
    expect(standby.feedPcm16Frame(makePcmFrame(4000))).toBe(true)

    expect(standby.checkWakePhrase('今天天气不错')).toBe(false)
    expect(standby.checkWakePhrase('小秘书，帮我看下 PR')).toBe(true)
    expect(woke).toHaveBeenCalledTimes(1)
    expect(standby.getState().active).toBe(false)
    expect(standby.getState().lastReason).toBe('woke')
  })
})

describe('P1 protocol, speech-gate watchdog, summary accuracy & URL security hardening', () => {
  it('enforces https:// for public gateway URLs while allowing loopback and private/WireGuard http://', () => {
    expect(normalizeVoiceGatewayUrl('https://voice.zhesi.cc:8000/')).toBe(
      'https://voice.zhesi.cc:8000'
    )
    expect(normalizeVoiceGatewayUrl('http://127.0.0.1:8020')).toBe('http://127.0.0.1:8020')
    expect(normalizeVoiceGatewayUrl('http://100.64.0.2:8020')).toBe('http://100.64.0.2:8020')
    expect(normalizeVoiceGatewayUrl('http://192.168.1.5:8020')).toBe('http://192.168.1.5:8020')
    expect(() => normalizeVoiceGatewayUrl('http://voice.zhesi.cc:8000')).toThrow(/https:\/\//)
  })

  it('transitions tool_pending -> speaking on response output & ignores null response_id cancel', async () => {
    const sockets: HandoffFakeSocket[] = []
    const states: string[] = []
    const canceledIds: (string | null)[] = []
    const wsFactory = (url: string, protocols: string[]) => {
      const ws = new HandoffFakeSocket(url, protocols)
      sockets.push(ws)
      return ws
    }

    const client = new ButlerVoiceWsClient({
      onStateChange: (state) => states.push(state),
      onResponseCanceled: (id) => canceledIds.push(id)
    })
    const connectPromise = client.connect({
      gatewayUrl: 'https://voice.example.test',
      apiKey: 'secret-key',
      model: 'doubao-dialogue-1.2.6.1',
      wsFactory
    })
    sockets[0].open()
    await Promise.resolve()
    sockets[0].pushJson({
      type: 'session.created',
      protocol: VOICE_PROTOCOL_VERSION,
      session: { id: 'sess_p1', state: 'pending' }
    })
    await Promise.resolve()
    const parsed: unknown = JSON.parse(sockets[0].sentText[0])
    const eventId =
      typeof parsed === 'object' &&
      parsed !== null &&
      'event_id' in parsed &&
      typeof parsed.event_id === 'string'
        ? parsed.event_id
        : ''
    sockets[0].pushJson({
      type: 'session.updated',
      event_id: eventId,
      session: { id: 'sess_p1', state: 'listening' }
    })
    await connectPromise

    sockets[0].pushJson({
      type: 'tool.call',
      call_id: 'tc1',
      name: 'list_and_show_items',
      arguments: '{}',
      batch_id: 'b1'
    })
    expect(client.state).toBe('tool_pending')

    // Output text delta after tool_pending must transition state back to speaking.
    sockets[0].pushJson({
      type: 'response.output_text.delta',
      response_id: 'r1',
      delta: '查到了'
    })
    expect(client.state).toBe('speaking')

    // Empty cancel ack (response_id absent) must not transition state away from speaking.
    sockets[0].pushJson({ type: 'response.canceled', reason: 'client' })
    expect(client.state).toBe('speaking')
    expect(canceledIds).toEqual([null])
    expect(states).toContain('tool_pending')
  })

  it('unblocks IdleSpeechGate after 5s silence watchdog or noteUserSpeechFailed', async () => {
    vi.useFakeTimers()
    const spoken: string[] = []
    const gate = new IdleSpeechGate({
      minUserIdleMs: 1_500,
      userSpeechHoldTimeoutMs: 5_000,
      onSpeak: (ann) => {
        spoken.push(ann.text)
      }
    })
    gate.setSessionState('listening')
    gate.noteUserSpeechStarted()
    gate.enqueue('job1', '调研1完成了')
    expect(spoken).toEqual([])

    // Failed transcription unblocks immediately after idle gap
    gate.noteUserSpeechFailed()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(spoken).toEqual(['调研1完成了'])

    // Ghost speech started with no completed -> 5s watchdog resets userSpeaking & flushes
    gate.noteUserSpeechStarted()
    gate.enqueue('job2', '调研2完成了')
    await vi.advanceTimersByTimeAsync(4_900)
    expect(spoken).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(spoken).toEqual(['调研1完成了', '调研2完成了'])
    gate.dispose()
  })

  it('classifies pure read-only status checks as chitchat and avoids repeating send_to_main_agent in follow-ups', () => {
    const readonlySummary = buildCallSummary({
      callId: 'c_ro',
      startedAt: 1_000,
      endedAt: 15_000,
      targetLabel: '主会话',
      archivePath: '/tmp/c_ro.md',
      turns: [
        { role: 'user', text: '帮我看下现在什么状态？', timestamp: 2_000 },
        {
          role: 'assistant',
          text: '一切正常，没有阻塞。',
          playedText: '一切正常，没有阻塞。',
          timestamp: 5_000
        }
      ],
      toolRecords: []
    })
    expect(readonlySummary.classification).toBe('chitchat')

    const deduped = buildCallSummary({
      callId: 'c_dedup',
      startedAt: 1_000,
      endedAt: 20_000,
      targetLabel: '主会话',
      archivePath: '/tmp/c_dedup.md',
      turns: [{ role: 'user', text: '帮我修复登录页的超时提示', timestamp: 2_000 }],
      toolRecords: [
        {
          callId: 'tc_send',
          toolName: 'send_to_main_agent',
          argsSummary: '帮我修复登录页的超时提示',
          resultSummary: '已发给主会话执行：帮我修复登录页的超时提示',
          mutated: true,
          referenceIds: [],
          executedAt: 4_000
        }
      ]
    })
    expect(deduped.classification).toBe('actionable')
    expect(deduped.followUps).toEqual([])
  })
})
