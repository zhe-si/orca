import { describe, expect, it, vi } from 'vitest'
import {
  assembleSessionBrief,
  BRIEF_MAX_ESTIMATED_TOKENS,
  buildCallSummary,
  buildSecretarySystemPrompt,
  buildVoiceSubprotocols,
  BUTLER_VOICE_TOOLS,
  ButlerVoiceWsClient,
  effectiveTurnText,
  IdleSpeechGate,
  injectVoiceSessionContext,
  isMutatingToolCall,
  maskVoiceApiKey,
  normalizeOpeningContextPairs,
  normalizeVoiceGatewayUrl,
  PlaybackPositionTracker,
  serializeToolResult,
  snapOpenedSentenceEnd,
  stripTranscriptNoise,
  toVoiceWsUrl,
  validateVoiceApiKey,
  VOICE_DIALOGUE_MODEL_ID,
  VOICE_PROTOCOL_VERSION,
  type VoiceWsLike
} from './index'

class FakeVoiceWebSocket implements VoiceWsLike {
  readyState = 0
  bufferedAmount = 0
  binaryType = 'arraybuffer'
  readonly sentText: string[] = []
  readonly sentBinary: Uint8Array[] = []
  readonly protocols: string[]
  readonly url: string
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor(url: string, protocols: string[]) {
    this.url = url
    this.protocols = protocols
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const bucket = this.listeners.get(type) ?? new Set()
    bucket.add(listener)
    this.listeners.set(type, bucket)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: string, event: unknown = {}): void {
    const snapshot = Array.from(this.listeners.get(type) ?? [])
    for (const listener of snapshot) {
      listener(event)
    }
  }

  open(): void {
    this.readyState = 1
    this.emit('open')
  }

  pushServerJson(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) })
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data === 'string') {
      this.sentText.push(data)
    } else if (data instanceof Uint8Array) {
      this.sentBinary.push(new Uint8Array(data))
    } else {
      this.sentBinary.push(new Uint8Array(data))
    }
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3
    this.emit('close', { code, reason, wasClean: code === 1000 })
  }
}

describe('butler-voice layered session brief & prompt philosophy', () => {
  it('enforces authentic phone-secretary style and full authorization without mechanical command repetition', () => {
    const prompt = buildSecretarySystemPrompt({
      targetLabel: 'Bot「研发助理」会话',
      workspaceSummary: '分支 butler/main',
      botSoulExcerpt: '负责推进核心工程落地',
      botMemoryExcerpt: '偏好最小改动隔离上游',
      recentTurns: [],
      needsYouSummaries: ['[研发助理 #12] 确认 Phase 1 接口命名'],
      activeWorkerSummaries: ['调研 Worker（状态：working）']
    })

    expect(prompt).toContain('先给结论')
    expect(prompt).toContain('绝对禁止复述命令行')
    expect(prompt).toContain('全部执行授权')
    expect(prompt).toContain('绝不要机械要求老板复述命令')
    expect(prompt).toContain('挂断后系统不会再弹二次确认弹窗')
    expect(prompt).not.toContain('高危写操作强制复述')
  })

  it('strips fenced code blocks and verbose JSON noise and keeps assembled brief strictly under 4K tokens', () => {
    const noisyText = [
      '请帮我看一下这段配置：',
      `\`\`\`ts\n${'const line = 1234567890;\n'.repeat(80)}\`\`\``,
      JSON.stringify({ hugeLog: 'x'.repeat(400) }),
      '最后决定采用独立模块方案。'
    ].join('\n')

    const cleaned = stripTranscriptNoise(noisyText)
    expect(cleaned).toContain('[已省略代码片段]')
    expect(cleaned).not.toContain('const line = 1234567890')

    const turns = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      text: `${noisyText} 第${i}轮讨论内容`.repeat(3)
    }))

    const brief = assembleSessionBrief({
      targetLabel: 'Workspace butler/main',
      recentTurns: turns,
      needsYouSummaries: ['[BotA #1] 审批发布计划'],
      activeWorkerSummaries: []
    })

    expect(brief.estimatedTokens).toBeLessThanOrEqual(BRIEF_MAX_ESTIMATED_TOKENS)
    expect(brief.openingContext.length % 2).toBe(0)
    expect(brief.openingContext[0]?.role).toBe('user')
    expect(brief.greeting).toContain('待拍板')
  })

  it('normalizes consecutive same-role turns and drops leading assistant turns', () => {
    const pairs = normalizeOpeningContextPairs([
      { role: 'assistant', text: '开场白' },
      { role: 'user', text: '第一句' },
      { role: 'user', text: '补充一句' },
      { role: 'assistant', text: '收到' },
      { role: 'user', text: '未回答的尾句' }
    ])
    expect(pairs).toEqual([
      { role: 'user', text: '第一句；补充一句' },
      { role: 'assistant', text: '收到' }
    ])
  })
})

describe('PlaybackPositionTracker & snapOpenedSentenceEnd', () => {
  it('tracks exact playback cursor and freezes strictly at heard text on barge-in', () => {
    const tracker = new PlaybackPositionTracker(24_000)
    tracker.beginResponse('resp_1')
    tracker.appendText('resp_1', '第一句话已经说完。第二句话还没来得及播出来。')
    tracker.finishText('resp_1', '第一句话已经说完。第二句话还没来得及播出来。')
    tracker.finishAudio('resp_1', 24_000)

    const live = tracker.position(7_000)
    expect(live?.basis).toBe('exact')

    const frozen = tracker.cancelResponse('resp_1', 7_000)
    expect(frozen?.basis).toBe('exact')
    expect(frozen?.playedText).toBe('第一句话已经说完。')
    expect(frozen?.playedText).not.toContain('第二句话')
  })

  it('snaps safely without splitting UTF-16 surrogate pairs', () => {
    const text = '方案已经确定😀。后面的细节不需要重复。'
    const snapped = snapOpenedSentenceEnd(text, 7, true)
    expect(text.slice(0, snapped)).toBe('方案已经确定😀。')
  })
})

describe('IdleSpeechGate', () => {
  it('blocks announcements while speaking or within 1.5s of user speech and fires once idle', () => {
    let nowMs = 10_000
    const timers: { delay: number; fn: () => void; cleared: boolean }[] = []
    const spoken: string[] = []

    const gate = new IdleSpeechGate({
      minUserIdleMs: 1_500,
      now: () => nowMs,
      schedule: (fn, delay) => {
        const entry = { delay, fn, cleared: false }
        timers.push(entry)
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test-only fake timer handle passed back verbatim to cancelTimer.
        return entry as unknown as ReturnType<typeof setTimeout>
      },
      cancelTimer: (handle) => {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test-only fake timer handle created by schedule above.
        const entry = handle as unknown as { cleared: boolean }
        entry.cleared = true
      },
      onSpeak: (announcement) => {
        spoken.push(announcement.text)
      }
    })

    gate.setSessionState('speaking')
    gate.enqueue('job_1', '刚派去查的接口结果回来了。')
    expect(spoken).toEqual([])
    expect(gate.pendingCount).toBe(1)

    // User barges in and speaks as AI yields to listening; gate must wait 1.5s after completion
    gate.noteUserSpeechStarted()
    gate.setSessionState('listening')
    nowMs = 10_200
    gate.noteUserSpeechDelta()
    nowMs = 10_500
    gate.noteUserSpeechCompleted()
    expect(spoken).toEqual([])
    expect(timers.length).toBeGreaterThan(0)

    // Still under 1.5s idle -> stays queued
    nowMs = 11_400
    expect(gate.canSpeakNow()).toBe(false)

    // After 1.5s idle -> fires cleanly
    nowMs = 12_100
    for (const timer of timers) {
      if (!timer.cleared) {
        timer.fn()
      }
    }
    expect(spoken).toEqual(['刚派去查的接口结果回来了。'])
    expect(gate.pendingCount).toBe(0)
  })

  it('deduplicates announcement ids and respects mute', () => {
    const spoken: string[] = []
    const gate = new IdleSpeechGate({
      now: () => 5_000,
      onSpeak: (a) => {
        spoken.push(a.id)
      }
    })
    gate.setSessionState('listening')
    gate.setMuted(true)
    gate.enqueue('job_dup', '消息一')
    gate.enqueue('job_dup', '消息一重复')
    expect(gate.pendingCount).toBe(1)
    expect(spoken).toEqual([])

    gate.setMuted(false)
    expect(spoken).toEqual(['job_dup'])
  })
})

describe('buildCallSummary zero-click routing & anti-duplication section', () => {
  it('classifies pure chitchat / read-only check as chitchat', () => {
    const summary = buildCallSummary({
      callId: 'call_chat',
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_045_000,
      targetLabel: 'Bot「研发助理」',
      turns: [
        {
          role: 'user',
          text: '现在进度怎么样？',
          timestamp: 1_700_000_010_000
        },
        {
          role: 'assistant',
          text: '一切顺利，目前没有阻塞项。',
          playedText: '一切顺利，目前没有阻塞项。',
          timestamp: 1_700_000_020_000
        }
      ],
      toolRecords: [
        {
          callId: 't1',
          toolName: 'list_and_show_items',
          argsSummary: 'onlyNeedsYou=true',
          resultSummary: '查询事项共 0 条',
          mutated: false,
          referenceIds: [],
          executedAt: 1_700_000_015_000
        }
      ],
      archivePath: '/tmp/voice-logs/call_chat.md'
    })

    expect(summary.classification).toBe('chitchat')
  })

  it('classifies actionable call with explicit anti-duplication block and truncates interrupted AI speech', () => {
    const summary = buildCallSummary({
      callId: 'call_work',
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_120_000,
      targetLabel: 'Bot「研发助理」',
      turns: [
        {
          role: 'user',
          text: '就按方案一推进，顺便帮我把事项 12 标记完成，然后继续补单测。',
          timestamp: 1_700_000_010_000
        },
        {
          role: 'assistant',
          text: '好的，已经把事项 12 标完了。未播出的后半句不要写进纪要。',
          playedText: '好的，已经把事项 12 标完了。',
          interrupted: true,
          timestamp: 1_700_000_030_000
        }
      ],
      toolRecords: [
        {
          callId: 't2',
          toolName: 'act_on_item',
          argsSummary: 'action=status, itemRef=12, status=done',
          resultSummary: '已将事项 #12（接口确认）状态更新为 done',
          mutated: true,
          referenceIds: ['#12'],
          executedAt: 1_700_000_025_000
        }
      ],
      archivePath: '/tmp/voice-logs/call_work.md'
    })

    expect(summary.classification).toBe('actionable')
    expect(summary.markdown).toContain('### 2. 已由语音秘书直接执行（请勿重复执行）')
    expect(summary.markdown).toContain('已将事项 #12（接口确认）状态更新为 done（关联标识：#12）')
    expect(summary.archiveMarkdown).toContain('好的，已经把事项 12 标完了。')
    expect(summary.archiveMarkdown).not.toContain('未播出的后半句不要写进纪要')
    expect(
      effectiveTurnText({
        role: 'assistant',
        text: '全文很长',
        playedText: '已播部分',
        timestamp: 1
      })
    ).toBe('已播部分')
  })
})

describe('ButlerVoiceWsClient protocol, tool calls, resume & HTTP inject', () => {
  it('validates URL/keys, performs handshake, dispatches tool.call, and resumes with resume.<id> after code 1006', async () => {
    expect(normalizeVoiceGatewayUrl('https://voice.zhesi.cc:8000/')).toBe(
      'https://voice.zhesi.cc:8000'
    )
    expect(toVoiceWsUrl('https://voice.zhesi.cc:8000')).toBe(
      'wss://voice.zhesi.cc:8000/v1/voice/ws'
    )
    expect(validateVoiceApiKey('vk_test_1234567890')).toBe('vk_test_1234567890')
    expect(maskVoiceApiKey('vk_test_1234567890')).toBe('vk_t…7890')
    expect(buildVoiceSubprotocols('vk_test_1234567890', 'sess_1')).toEqual([
      'voice',
      'bearer.vk_test_1234567890',
      'resume.sess_1'
    ])

    const sockets: FakeVoiceWebSocket[] = []
    const toolCalls: { callId: string; name: string }[] = []
    const resumedStates: string[] = []

    const client = new ButlerVoiceWsClient({
      onToolCall: (call) => toolCalls.push({ callId: call.callId, name: call.name }),
      onResumed: (state) => resumedStates.push(state)
    })

    const connectPromise = client.connect({
      gatewayUrl: 'https://voice.zhesi.cc:8000',
      apiKey: 'vk_test_1234567890',
      model: VOICE_DIALOGUE_MODEL_ID,
      tools: BUTLER_VOICE_TOOLS,
      wsFactory: (url, protocols) => {
        const ws = new FakeVoiceWebSocket(url, protocols)
        sockets.push(ws)
        queueMicrotask(() => {
          ws.open()
          if (protocols.some((p) => p.startsWith('resume.'))) {
            ws.pushServerJson({
              type: 'session.resumed',
              session: { id: 'sess_abc', state: 'listening' }
            })
          } else {
            ws.pushServerJson({
              type: 'session.created',
              protocol: VOICE_PROTOCOL_VERSION,
              session: { id: 'sess_abc', state: 'pending' }
            })
          }
        })
        return ws
      }
    })

    await vi.waitFor(() => {
      expect(sockets[0]?.sentText.length).toBe(1)
    })
    const updateMsg: unknown = JSON.parse(sockets[0].sentText[0])
    expect(
      typeof updateMsg === 'object' && updateMsg !== null && 'type' in updateMsg && updateMsg.type
    ).toBe('session.update')
    const updateEventId =
      typeof updateMsg === 'object' && updateMsg !== null && 'event_id' in updateMsg
        ? updateMsg.event_id
        : undefined
    sockets[0].pushServerJson({
      type: 'session.updated',
      event_id: updateEventId,
      session: { id: 'sess_abc', state: 'listening' }
    })

    const { sessionId } = await connectPromise
    expect(sessionId).toBe('sess_abc')
    expect(sockets[0].protocols).toEqual(['voice', 'bearer.vk_test_1234567890'])

    sockets[0].pushServerJson({
      type: 'tool.call',
      call_id: 'call_1',
      name: 'act_on_item',
      arguments: '{"action":"status","itemRef":"12","status":"done"}',
      batch_id: 'b_1'
    })
    expect(toolCalls).toEqual([{ callId: 'call_1', name: 'act_on_item' }])
    client.sendToolResult('call_1', JSON.stringify({ ok: true }))
    expect(sockets[0].sentText.some((m) => m.includes('"type":"tool.result"'))).toBe(true)

    // Unclean drop (1006) triggers automatic resume.<sessionId>
    client.setMuted(true)
    sockets[0].close(1006, 'network drop')

    await vi.waitFor(
      () => {
        expect(sockets.length).toBe(2)
        expect(resumedStates).toEqual(['listening'])
      },
      { timeout: 2_000 }
    )
    expect(sockets[1].protocols).toEqual(['voice', 'bearer.vk_test_1234567890', 'resume.sess_abc'])
    expect(sockets[1].sentText.some((m) => m.includes('"type":"input_audio_buffer.mute"'))).toBe(
      true
    )
  })

  it('calls POST /v1/voice/sessions/:id/inject with Bearer auth and respects tool schema helpers', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        status: 'applied'
      })
    }))

    const response = await injectVoiceSessionContext({
      gatewayUrl: 'https://voice.zhesi.cc:8000',
      apiKey: 'vk_test_1234567890',
      sessionId: 'sess_inject_1',
      text: '调研完成',
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test-only minimal fetch mock implementing ok/status/json.
      fetchImpl: fetchMock as unknown as typeof fetch
    })

    expect(response.status).toBe('applied')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://voice.zhesi.cc:8000/v1/voice/sessions/sess_inject_1/inject',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer vk_test_1234567890'
        })
      })
    )

    expect(isMutatingToolCall('act_on_item', { action: 'comment' })).toBe(true)
    expect(isMutatingToolCall('manage_workers', { action: 'list' })).toBe(false)
    expect(isMutatingToolCall('manage_workers', { action: 'approve' })).toBe(true)
    expect(serializeToolResult({ huge: 'a'.repeat(9000) }).length).toBeLessThanOrEqual(6_000)
  })
})
