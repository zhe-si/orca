import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  VOICE_INPUT_FRAME_BYTES,
  VOICE_PROTOCOL_VERSION,
  type ButlerVoiceRuntimeEvent,
  type VoiceWsLike
} from '../../packages/butler-voice/src'
import { finishButlerVoiceCall } from './call-wrap-up'
import { DoubaoAsrTranscriptionSession, type DoubaoAsrEvent } from './doubao-asr-session'
import type { ButlerVoiceBotItemSummary, ButlerVoiceRuntimeHost } from './runtime-host-contract'
import { executeButlerVoiceTool } from './tool-router'

class MockAsrSocket implements VoiceWsLike {
  readyState = 0
  bufferedAmount = 0
  binaryType = 'arraybuffer'
  readonly sentText: string[] = []
  readonly sentBinary: Uint8Array[] = []
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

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

  openAndAccept(): void {
    this.readyState = 1
    this.emit('open')
    this.emit('message', {
      data: JSON.stringify({
        type: 'session.created',
        protocol: VOICE_PROTOCOL_VERSION,
        session: { id: 'asr_sess_1', state: 'pending' }
      })
    })
  }

  pushJson(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) })
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data === 'string') {
      this.sentText.push(data)
      const parsed: unknown = JSON.parse(data)
      const eventType =
        typeof parsed === 'object' && parsed !== null && 'type' in parsed ? parsed.type : undefined
      const eventId =
        typeof parsed === 'object' && parsed !== null && 'event_id' in parsed
          ? parsed.event_id
          : undefined
      if (eventType === 'session.update') {
        this.pushJson({
          type: 'session.updated',
          event_id: eventId,
          session: { id: 'asr_sess_1', state: 'listening' }
        })
      } else if (eventType === 'session.close') {
        this.pushJson({ type: 'session.closed', reason: 'client_close' })
      }
    } else if (data instanceof Uint8Array) {
      this.sentBinary.push(new Uint8Array(data))
    } else {
      this.sentBinary.push(new Uint8Array(data))
    }
  }

  close(code = 1000): void {
    this.readyState = 3
    this.emit('close', { code, wasClean: code === 1000 })
  }
}

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

function createStubHost(): {
  host: ButlerVoiceRuntimeHost
  commentBotItem: ReturnType<typeof vi.fn>
  setBotItemStatus: ReturnType<typeof vi.fn>
} {
  const item: ButlerVoiceBotItemSummary = {
    uid: 'uid_item_12',
    number: 12,
    title: '确认 Phase 1 验收门禁',
    status: 'needs_you',
    description: '请确认门禁范围',
    lastEventId: 3
  }
  const commentBotItem = vi.fn(async () => ({ eventId: 4 }))
  const setBotItemStatus = vi.fn(async () => undefined)
  const host: ButlerVoiceRuntimeHost = {
    getSettingsAccess: () => null,
    listBots: () => [{ id: 'bot_1', name: '研发助理', homeFolder: null }],
    botOfWorkspace: () => 'bot_1',
    listWorktrees: async () => [{ id: 'wt_1', branch: 'butler/main' }],
    ensureStructuredAgentSessionHost: async () => undefined,
    sendToTerminalPane: async () => false,
    listAiVaultSessions: async () => ({ sessions: [] }),
    listArtifacts: async () => ({ artifacts: [] }),
    readFileChunk: async () => ({ content: '' }),
    readFilePreview: async () => ({ content: '' }),
    listBotItems: async () => [item],
    getBotItem: async (ref) => (ref.replace(/^#/, '') === '12' || ref === item.uid ? item : null),
    getBotItemEvents: async () => [],
    addBotItem: async () => ({ uid: 'uid_new', number: 13 }),
    commentBotItem,
    snoozeBotItem: async () => undefined,
    setBotItemStatus,
    listSessionWorkers: async () => [],
    readWorkerDetails: (dispatchId) => ({
      dispatchId,
      state: 'working',
      progressNote: '正在跑单测',
      taskTitle: '单测验证',
      result: null,
      lastError: null
    }),
    replyWorkerQuestion: async () => ({
      ok: true,
      answerId: 'ans_1',
      dispatchId: 'disp_1'
    }),
    approveWorkerPrompt: async () => ({ ok: true })
  }
  return { host, commentBotItem, setBotItemStatus }
}

describe('DoubaoAsrTranscriptionSession', () => {
  it('streams 16kHz 20ms s16le frames, forwards hotwords, and emits real-time partial/final events', async () => {
    const events: DoubaoAsrEvent[] = []
    let mockSocket: MockAsrSocket | null = null

    const session = new DoubaoAsrTranscriptionSession({
      readAuth: async () => ({
        gatewayUrl: 'https://voice.zhesi.cc:8000',
        apiKey: 'vk_test_asr_key_1234',
        voice: 'zh_female_vv_jupiter_bigtts'
      }),
      sink: (event) => events.push(event),
      vocabulary: ['Orca', 'ButlerVoice'],
      wsFactory: () => {
        mockSocket = new MockAsrSocket()
        queueMicrotask(() => mockSocket?.openAndAccept())
        return mockSocket
      }
    })

    await session.start()
    expect(mockSocket).not.toBeNull()
    const updateMsg: unknown = JSON.parse(mockSocket!.sentText[0])
    expect(updateMsg).toMatchObject({
      model: 'doubao-asr-realtime-2.0',
      options: { keywords: ['Orca', 'ButlerVoice'] }
    })
    expect(mockSocket!.sentText[0]).not.toContain('"hotwords"')

    // Feed 40ms of 48kHz audio -> resamples to 640 samples (1280 bytes = two 640B 20ms frames)
    const pcm48k = new Float32Array(1920).fill(0.25)
    session.feedAudio(pcm48k, 48_000)
    expect(mockSocket!.sentBinary.length).toBe(2)
    expect(mockSocket!.sentBinary[0].byteLength).toBe(VOICE_INPUT_FRAME_BYTES)

    mockSocket!.pushJson({
      type: 'input_audio_transcription.started',
      utterance_id: 'u_1'
    })
    mockSocket!.pushJson({
      type: 'input_audio_transcription.delta',
      utterance_id: 'u_1',
      text: '帮我打开语音秘书',
      revision: 1
    })
    mockSocket!.pushJson({
      type: 'input_audio_transcription.completed',
      utterance_id: 'u_1',
      text: '帮我打开语音秘书设置'
    })

    const tailText = await session.finish()
    expect(tailText).toBe('')
    expect(events).toEqual([
      { type: 'partial', text: '帮我打开语音秘书' },
      { type: 'final', text: '帮我打开语音秘书设置' }
    ])
    expect(session.lastUtterance).toBe('u_1')
  })

  it('waits for short-word final utterance on finish even before any partial arrives', async () => {
    const events: DoubaoAsrEvent[] = []
    let mockSocket: MockAsrSocket | null = null
    const session = new DoubaoAsrTranscriptionSession({
      readAuth: async () => ({
        gatewayUrl: 'https://voice.zhesi.cc:8000',
        apiKey: 'vk_test_asr_key_1234',
        voice: 'zh_female_vv_jupiter_bigtts'
      }),
      sink: (event) => events.push(event),
      tailSilenceBatchDelayMs: 0,
      wsFactory: () => {
        mockSocket = new MockAsrSocket()
        queueMicrotask(() => mockSocket?.openAndAccept())
        return mockSocket
      }
    })
    await session.start()
    session.feedAudio(new Float32Array(640).fill(0.2), 16_000)
    const finishPromise = session.finish()
    setTimeout(() => {
      mockSocket?.pushJson({
        type: 'input_audio_transcription.completed',
        utterance_id: 'u_short',
        text: '确认'
      })
    }, 15)
    await finishPromise
    expect(events).toEqual([{ type: 'final', text: '确认' }])
  })
})

describe('finishButlerVoiceCall zero-click automatic wrap-up', () => {
  it('silently archives pure chitchat without calling main-session delivery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'butler-voice-logs-'))
    tempDirs.push(dir)
    const deliver = vi.fn(async () => ({ delivered: true, mode: 'sent' as const }))
    const { host } = createStubHost()

    const result = await finishButlerVoiceCall(
      host,
      {
        callId: 'call_quiet',
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_030_000,
        target: { sessionId: 'sess_1', label: '主会话' },
        turns: [
          { role: 'user', text: '今天天气不错', timestamp: 1_700_000_005_000 },
          { role: 'assistant', text: '确实挺舒服的。', timestamp: 1_700_000_010_000 }
        ],
        toolRecords: []
      },
      { archiveRootDir: dir, deliver }
    )

    expect(result.classification).toBe('chitchat')
    expect(result.deliveredToMainSession).toBe(false)
    expect(result.deliveryMode).toBe('archived_only')
    expect(deliver).not.toHaveBeenCalled()
    const archived = await readFile(result.archivePath, 'utf8')
    expect(archived).toContain('纯闲聊/查信息')
  })

  it('immediately auto-delivers actionable call summary with anti-duplication block (zero click)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'butler-voice-logs-'))
    tempDirs.push(dir)
    const deliveredMessages: string[] = []
    const deliver = vi.fn(async (_target: unknown, markdown: string) => {
      deliveredMessages.push(markdown)
      return {
        delivered: true,
        mode: 'queued' as const,
        clientMessageId: 'msg_1'
      }
    })
    const { host } = createStubHost()

    const result = await finishButlerVoiceCall(
      host,
      {
        callId: 'call_action',
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_090_000,
        target: { sessionId: 'sess_1', label: '研发主会话' },
        turns: [
          {
            role: 'user',
            text: '拍板采用独立隔离架构，马上继续实现下一步。',
            timestamp: 1_700_000_010_000
          }
        ],
        toolRecords: [
          {
            callId: 'tc_1',
            toolName: 'act_on_item',
            argsSummary: 'action=comment, itemRef=7',
            resultSummary: '已回复事项 #7（架构评审）：同意按隔离方案执行',
            mutated: true,
            referenceIds: ['#7'],
            executedAt: 1_700_000_020_000
          }
        ]
      },
      { archiveRootDir: dir, deliver }
    )

    expect(result.classification).toBe('actionable')
    expect(result.deliveredToMainSession).toBe(true)
    expect(result.deliveryMode).toBe('queued')
    expect(deliver).toHaveBeenCalledTimes(1)
    const deliveredMarkdown = deliveredMessages[0]
    expect(deliveredMarkdown).toContain('### 2. 已由语音秘书直接执行（请勿重复执行）')
    expect(deliveredMarkdown).toContain('已回复事项 #7（架构评审）')
  })
})

describe('executeButlerVoiceTool full-authorization runtime routing', () => {
  it('executes item list, comment, status alias, worker read, and end_voice_call directly', async () => {
    const { host, commentBotItem, setBotItemStatus } = createStubHost()
    const emitted: ButlerVoiceRuntimeEvent[] = []
    const ctx = {
      host,
      callId: 'call_tools',
      voiceSessionId: 'voice_sess_1',
      target: { sessionId: 'sess_1', botId: 'bot_1' },
      emitEvent: (ev: ButlerVoiceRuntimeEvent) => emitted.push(ev)
    }

    const listRes = await executeButlerVoiceTool('c1', 'list_and_show_items', '{}', ctx)
    expect(listRes.ok).toBe(true)
    expect(listRes.companionCard?.kind).toBe('items')
    expect(emitted.some((e) => e.type === 'companion-card')).toBe(true)

    const commentRes = await executeButlerVoiceTool(
      'c2',
      'act_on_item',
      JSON.stringify({ action: 'comment', itemRef: '#12', text: '全绿即可合并' }),
      ctx
    )
    expect(commentRes.ok).toBe(true)
    expect(commentRes.record.mutated).toBe(true)
    expect(commentBotItem).toHaveBeenCalledWith('uid_item_12', '全绿即可合并')

    const statusRes = await executeButlerVoiceTool(
      'c3',
      'act_on_item',
      JSON.stringify({ action: 'status', itemRef: '12', status: 'in_progress' }),
      ctx
    )
    expect(statusRes.ok).toBe(true)
    expect(setBotItemStatus).toHaveBeenCalledWith('uid_item_12', 'working', undefined)

    const workerRes = await executeButlerVoiceTool(
      'c4',
      'manage_workers',
      JSON.stringify({ action: 'read', dispatchId: 'disp_1' }),
      ctx
    )
    expect(workerRes.ok).toBe(true)
    expect(workerRes.output).toContain('正在跑单测')

    const endRes = await executeButlerVoiceTool(
      'c5',
      'end_voice_call',
      JSON.stringify({ reason: '老板说先这样' }),
      ctx
    )
    expect(endRes.ok).toBe(true)
    expect(endRes.shouldEndCall).toBe(true)
  })

  it('dispatches background research, calls HTTP inject, and emits research-completed event', async () => {
    const { host } = createStubHost()
    const emitted: ButlerVoiceRuntimeEvent[] = []
    const injectMock = vi.fn(async () => ({ status: 'applied' as const }))

    process.env.BUTLER_VOICE_API_KEY = 'vk_test_research_key'
    try {
      const dispatchRes = await executeButlerVoiceTool(
        'c6',
        'dispatch_background_research',
        JSON.stringify({
          topic: '确认 Phase 1 验收门禁',
          instructions: '排查关联事项与历史线索'
        }),
        {
          host,
          callId: 'call_research',
          voiceSessionId: 'voice_sess_research',
          target: { botId: 'bot_1' },
          emitEvent: (ev) => emitted.push(ev),
          injectContext: injectMock
        }
      )

      expect(dispatchRes.ok).toBe(true)
      expect(dispatchRes.record.mutated).toBe(true)

      await vi.waitFor(() => {
        expect(emitted.some((e) => e.type === 'research-completed')).toBe(true)
      })
      expect(injectMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'voice_sess_research',
          apiKey: 'vk_test_research_key'
        })
      )
      const doneEvent = emitted.find((e) => e.type === 'research-completed')
      expect(doneEvent?.type === 'research-completed' && doneEvent.injected).toBe(true)
    } finally {
      delete process.env.BUTLER_VOICE_API_KEY
    }
  })
})
