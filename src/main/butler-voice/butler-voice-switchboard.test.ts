import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ButlerVoiceRuntimeEvent } from '../../packages/butler-voice/src'
import { VoiceHandoffRegistry } from './handoff-registry'
import type { ButlerVoiceBotItemSummary, ButlerVoiceRuntimeHost } from './runtime-host-contract'
import { ButlerVoiceSignalingServer, validateSignalingUrl } from './signaling-server'
import { ButlerVoiceSwitchboard, isInDndWindow } from './switchboard'
import { flushSwitchboardStateWrites } from './switchboard-store'
import { executeButlerVoiceTool } from './tool-router'
import { VoiceSecretaryPart } from './voice-secretary-part'

const tempDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  await flushSwitchboardStateWrites()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function makeHost(items: ButlerVoiceBotItemSummary[] = []): ButlerVoiceRuntimeHost {
  return {
    getSettingsAccess: () => null,
    listBots: () => [],
    botOfWorkspace: () => null,
    listWorktrees: async () => [],
    ensureStructuredAgentSessionHost: async () => undefined,
    sendToTerminalPane: async () => true,
    listAiVaultSessions: async () => [],
    listArtifacts: async () => [],
    readFileChunk: async () => ({ content: '' }),
    readFilePreview: async () => ({ content: '' }),
    listBotItems: async () => items,
    getBotItem: async (ref) =>
      items.find((item) => item.uid === ref || String(item.number) === ref.replace(/^#/, '')) ??
      null,
    getBotItemEvents: async () => [],
    addBotItem: async () => ({ uid: 'new', number: 99 }),
    commentBotItem: async () => ({ eventId: 1 }),
    snoozeBotItem: async () => undefined,
    setBotItemStatus: async () => undefined,
    listSessionWorkers: async () => [],
    readWorkerDetails: () => ({
      dispatchId: 'd1',
      state: 'running',
      progressNote: null,
      taskTitle: null,
      result: null,
      lastError: null
    }),
    replyWorkerQuestion: async () => ({ ok: true, answerId: 'a1', dispatchId: 'd1' }),
    approveWorkerPrompt: async () => ({ ok: true })
  }
}

function localTimestamp(hour: number, minute = 0): number {
  const date = new Date(2026, 11, 27, hour, minute, 0, 0)
  return date.getTime()
}

describe('Secretary Switchboard 3-tier routing, aggregation & snooze callback loop', () => {
  it('never rings when boss is at desktop or away < 2 minutes, and rings once away >= 2m outside DND', async () => {
    vi.useFakeTimers()
    const dir = await mkdtemp(join(tmpdir(), 'orca-sb-'))
    tempDirs.push(dir)
    const stateFile = join(dir, 'switchboard.json')
    const events: ButlerVoiceRuntimeEvent[] = []
    let currentTime = localTimestamp(10, 0)

    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(),
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => null,
      stateFilePath: stateFile,
      now: () => currentTime
    })

    // Boss at computer (desktopAway = false): MUST NOT ring.
    const atDesk = await sb.handleNotification({
      type: 'notification',
      desktopAway: false,
      emittedAt: currentTime,
      agentState: 'blocked',
      title: '支付模块待拍板',
      body: 'Needs you'
    })
    expect(atDesk).toBe('ignored')
    expect(events).toHaveLength(0)

    // Just stepped away locally via reportDesktopAway (0s elapsed < 2min): MUST NOT ring yet.
    sb.reportDesktopAway(true, currentTime)
    const justLeft = await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: currentTime,
      agentState: 'blocked',
      title: '发布策略待确认'
    })
    expect(justLeft).toBe('ignored')

    // Away for 2m05s: eligible to ring!
    currentTime += 125_000
    const awayRes = await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: currentTime,
      agentState: 'blocked',
      title: '发布策略待确认',
      body: '选灰度还是全量'
    })
    expect(awayRes).toBe('queued')

    // Wait 18s aggregation window.
    await vi.advanceTimersByTimeAsync(18_000)
    const incoming = events.filter((e) => e.type === 'incoming-call')
    expect(incoming).toHaveLength(1)
    if (incoming[0].type === 'incoming-call') {
      expect(incoming[0].call.callerDisplayName).toBe('Orca 秘书总机')
      expect(incoming[0].call.greeting).toContain('发布策略待确认')
    }
    sb.dispose()
  })

  it('queues the very first P0 alert when Orca notification already reports desktopAway=true or live host is away', async () => {
    vi.useFakeTimers()
    const dir = await mkdtemp(join(tmpdir(), 'orca-sb-first-'))
    tempDirs.push(dir)
    const events: ButlerVoiceRuntimeEvent[] = []
    let liveAway = true
    const nowMs = localTimestamp(14, 0)

    const host: ButlerVoiceRuntimeHost = {
      ...makeHost(),
      isDesktopAway: () => liveAway
    }
    const sb = new ButlerVoiceSwitchboard({
      host,
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => null,
      stateFilePath: join(dir, 'sb.json'),
      now: () => nowMs
    })
    await sb.saveConfig({ aggregationWindowMs: 0 })

    // First-ever P0 alert while away: MUST NOT be swallowed!
    const first = await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: nowMs,
      agentState: 'blocked',
      title: '首条急报：数据库迁移待拍板'
    })
    expect(first).toBe('queued')
    expect(events.filter((e) => e.type === 'incoming-call')).toHaveLength(1)
    sb.answerIncomingCall(sb.getRingingCall()!.callId)

    // Boss sits back at computer -> live host reports false -> scheduled callback must NOT ring.
    liveAway = false
    await sb.scheduleCallback({
      title: '延后回拨',
      reason: '30m后',
      fireAt: nowMs + 5_000
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(events.filter((e) => e.type === 'incoming-call')).toHaveLength(1)
    sb.dispose()
  })

  it('respects DND window (23:00-08:30) and never rings for unsubscribed normal notifications', async () => {
    vi.useFakeTimers()
    const dir = await mkdtemp(join(tmpdir(), 'orca-sb-dnd-'))
    tempDirs.push(dir)
    const events: ButlerVoiceRuntimeEvent[] = []
    const dndTime = localTimestamp(23, 30)
    const earlyMorning = localTimestamp(7, 15)
    const nextDaytime = new Date(2026, 11, 28, 10, 0, 0, 0).getTime()
    let clock = dndTime

    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(),
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => null,
      stateFilePath: join(dir, 'sb.json'),
      now: () => clock
    })
    const cfg = await sb.getConfig()
    expect(isInDndWindow(dndTime, cfg)).toBe(true)
    expect(isInDndWindow(earlyMorning, cfg)).toBe(true)
    expect(isInDndWindow(nextDaytime, cfg)).toBe(false)

    sb.reportDesktopAway(true, dndTime - 300_000)
    const blockedInDnd = await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: dndTime,
      agentState: 'blocked',
      title: '深夜审批'
    })
    expect(blockedInDnd).toBe('ignored')

    clock = nextDaytime
    // Daytime normal completion without subscription: ignored!
    const normalDone = await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: nextDaytime,
      source: 'agent',
      agentState: 'idle',
      worktreeId: 'wt-normal',
      title: '普通单测跑完了'
    })
    expect(normalDone).toBe('ignored')

    // Explicitly subscribed task ("这个跑完打给我"): rings!
    await sb.subscribeTaskCall({ label: '全量回归跑完', worktreeId: 'wt-sub' })
    const subscribedRes = await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: nextDaytime,
      source: 'agent',
      agentState: 'idle',
      worktreeId: 'wt-sub',
      title: '回归完成'
    })
    expect(subscribedRes).toBe('queued')
    await vi.advanceTimersByTimeAsync(18_000)
    expect(events.some((e) => e.type === 'incoming-call')).toBe(true)
    sb.dispose()
  })

  it('aggregates multiple concurrent P0 alerts within 18s into one unified call from Orca 秘书总机', async () => {
    vi.useFakeTimers()
    const dir = await mkdtemp(join(tmpdir(), 'orca-sb-agg-'))
    tempDirs.push(dir)
    const events: ButlerVoiceRuntimeEvent[] = []
    const nowMs = localTimestamp(14, 0)

    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(),
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => null,
      stateFilePath: join(dir, 'sb.json'),
      now: () => nowMs
    })
    sb.reportDesktopAway(true, nowMs - 300_000)

    await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: nowMs,
      notificationId: 'n1',
      agentState: 'blocked',
      title: '研发助理：上线方案二选一'
    })
    await vi.advanceTimersByTimeAsync(5_000)
    await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: nowMs + 5_000,
      notificationId: 'n2',
      source: 'plugin',
      title: '测试助理：Needs you 审批压测预算'
    })

    await vi.advanceTimersByTimeAsync(14_000)
    const calls = events.filter((e) => e.type === 'incoming-call')
    expect(calls).toHaveLength(1)
    if (calls[0].type === 'incoming-call') {
      expect(calls[0].call.callerDisplayName).toBe('Orca 秘书总机')
      expect(calls[0].call.agenda).toHaveLength(2)
      expect(calls[0].call.greeting).toContain('2 件')
    }
    sb.dispose()
  })

  it('injects new P0 alert into active call via HTTP /inject and never rings a second time', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-sb-inj-'))
    tempDirs.push(dir)
    const events: ButlerVoiceRuntimeEvent[] = []
    const injectMock = vi.fn(async () => ({ status: 'applied' as const }))

    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(),
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => ({
        callId: 'call_live',
        voiceSessionId: 'vs_live',
        target: { sessionId: 's1' }
      }),
      stateFilePath: join(dir, 'sb.json'),
      injectContext: injectMock,
      readAuth: async () => ({
        gatewayUrl: 'https://voice.example.test',
        apiKey: 'k_secret',
        voice: 'v1'
      })
    })

    const res = await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: localTimestamp(15, 0),
      agentState: 'blocked',
      title: '新进审批'
    })
    expect(res).toBe('injected')
    expect(injectMock).toHaveBeenCalledTimes(1)
    expect(injectMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'vs_live', text: expect.stringContaining('新进审批') })
    )
    expect(events.some((e) => e.type === 'incoming-call')).toBe(false)
    expect(events.some((e) => e.type === 'companion-card')).toBe(true)
    sb.dispose()
  })

  it('stops ringing after 25s no-answer or decline with zero redial and emits missed-call card', async () => {
    vi.useFakeTimers()
    const dir = await mkdtemp(join(tmpdir(), 'orca-sb-miss-'))
    tempDirs.push(dir)
    const events: ButlerVoiceRuntimeEvent[] = []
    const nowMs = localTimestamp(11, 0)

    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(),
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => null,
      stateFilePath: join(dir, 'sb.json'),
      now: () => nowMs
    })
    await sb.saveConfig({ aggregationWindowMs: 0, ringTimeoutMs: 25_000 })
    sb.reportDesktopAway(true, nowMs - 300_000)

    await sb.handleNotification({
      type: 'notification',
      desktopAway: true,
      emittedAt: nowMs,
      agentState: 'blocked',
      title: '预算审批'
    })
    expect(sb.getRingingCall()).not.toBeNull()

    // 25s no-answer -> cancels & posts missed-call card; advancing 10 more minutes NEVER redials.
    await vi.advanceTimersByTimeAsync(25_000)
    expect(sb.getRingingCall()).toBeNull()
    expect(events.filter((e) => e.type === 'missed-call-card')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(events.filter((e) => e.type === 'incoming-call')).toHaveLength(1)
    sb.dispose()
  })

  it('persists snooze scheduled_callback across reload and auto-cancels if item already resolved on desktop', async () => {
    vi.useFakeTimers()
    const dir = await mkdtemp(join(tmpdir(), 'orca-sb-snooze-'))
    tempDirs.push(dir)
    const stateFile = join(dir, 'sb.json')
    const nowMs = localTimestamp(15, 0)

    const items: ButlerVoiceBotItemSummary[] = [
      { uid: 'item-uid-1', number: 42, title: '确认发布时间', status: 'needs_you', lastEventId: 1 }
    ]
    const host = makeHost(items)
    const eventsA: ButlerVoiceRuntimeEvent[] = []
    const sb1 = new ButlerVoiceSwitchboard({
      host,
      emitEvent: (ev) => eventsA.push(ev),
      getActiveCall: () => null,
      stateFilePath: stateFile,
      now: () => nowMs
    })

    // Trigger snooze through act_on_item tool.
    const toolRes = await executeButlerVoiceTool(
      'tc_snooze',
      'act_on_item',
      JSON.stringify({ action: 'snooze', itemRef: '42', snoozeMinutes: 30 }),
      {
        host,
        callId: 'c1',
        target: {},
        emitEvent: () => undefined,
        scheduleCallback: (input) => sb1.scheduleCallback(input)
      }
    )
    expect(toolRes.ok).toBe(true)
    expect(sb1.listScheduledCallbacks()).toHaveLength(1)
    sb1.dispose()

    // Simulate process restart reloading persisted state:
    // Case A: Boss resolves #42 on desktop before 30m elapses -> auto-cancels, zero ring!
    items[0].status = 'done'
    let clock = nowMs
    const eventsReloaded: ButlerVoiceRuntimeEvent[] = []
    const sb2 = new ButlerVoiceSwitchboard({
      host,
      emitEvent: (ev) => eventsReloaded.push(ev),
      getActiveCall: () => null,
      stateFilePath: stateFile,
      now: () => clock
    })
    await sb2.ensureLoaded()
    await sb2.saveConfig({ aggregationWindowMs: 0 })
    sb2.reportDesktopAway(true, clock - 300_000)

    clock += 30 * 60_000
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(eventsReloaded.some((e) => e.type === 'incoming-call')).toBe(false)

    // Case B: New snoozed item stays needs_you -> fires callback on time!
    items.push({
      uid: 'item-uid-2',
      number: 43,
      title: '确认域名切换',
      status: 'needs_you',
      lastEventId: 2
    })
    await sb2.scheduleCallback({
      itemUid: 'item-uid-2',
      title: '确认域名切换',
      reason: '半小时后再打',
      fireAt: clock + 10_000
    })
    clock += 10_000
    await vi.advanceTimersByTimeAsync(10_000)
    const fired = eventsReloaded.filter((e) => e.type === 'incoming-call')
    expect(fired).toHaveLength(1)
    if (fired[0].type === 'incoming-call') {
      expect(fired[0].call.agenda[0].source).toBe('scheduled_callback')
      expect(fired[0].call.agenda[0].title).toBe('确认域名切换')
    }
    sb2.dispose()
  })

  it('enforces atomic single-claim and 28s TTL expiry on VoiceHandoffRegistry', () => {
    let clock = 1_000_000
    const registry = new VoiceHandoffRegistry({ now: () => clock, ttlMs: 28_000 })
    const handoff = registry.initiate({
      voiceSessionId: 'vs_1',
      callId: 'c_1',
      direction: 'desktop-to-mobile',
      target: { sessionId: 's1' },
      turns: [],
      toolRecords: [],
      companionCards: []
    })
    expect(registry.claim(handoff.handoffId)?.voiceSessionId).toBe('vs_1')
    // Second claim is rejected atomically.
    expect(registry.claim(handoff.handoffId)).toBeNull()

    const expiring = registry.initiate({
      voiceSessionId: 'vs_2',
      callId: 'c_2',
      direction: 'mobile-to-desktop',
      target: { sessionId: 's1' },
      turns: [],
      toolRecords: [],
      companionCards: []
    })
    clock += 29_000
    expect(registry.claim(expiring.handoffId)).toBeNull()
  })

  it('authenticates signaling WebSocket upgrades with high-entropy bearer token and enforces wss:// for public hosts', async () => {
    expect(() => validateSignalingUrl('ws://public.example.com:9000/sig')).toThrow(/wss:\/\//)
    expect(validateSignalingUrl('wss://public.example.com/sig')).toBe(
      'wss://public.example.com/sig'
    )
    expect(validateSignalingUrl('ws://100.64.0.2:9000/sig')).toBe('ws://100.64.0.2:9000/sig')

    const server = new ButlerVoiceSignalingServer()
    try {
      const creds = await server.getCredentials()
      const localUrl = `ws://127.0.0.1:${creds.port}/v1/butler-voice/signaling`

      // Unauthenticated upgrade MUST fail with 401.
      const unauthStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(localUrl)
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
        ws.on('error', () => undefined)
      })
      expect(unauthStatus).toBe(401)

      // Valid bearer token connects and receives broadcast incoming-call frame.
      const received = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(localUrl, { headers: { Authorization: creds.authHeader } })
        ws.on('error', reject)
        ws.on('message', (data) => {
          const text = String(data)
          if (text.includes('signaling.ready')) {
            server.broadcast({
              type: 'incoming-call',
              call: {
                callId: 'ring_sig_1',
                callerDisplayName: 'Orca 秘书总机',
                headline: '部署审批',
                greeting: '老板，部署需要拍板。',
                agenda: [],
                ringTimeoutMs: 25_000,
                target: {},
                createdAt: Date.now()
              }
            })
            return
          }
          ws.close()
          resolve(text)
        })
      })
      expect(received).toContain('ring_sig_1')
    } finally {
      server.dispose()
    }
  })

  it('binds executeTool to authoritative server-registered target and cleans up on VoiceSecretaryPart.dispose()', async () => {
    const sentPanes: string[] = []
    const host: ButlerVoiceRuntimeHost = {
      ...makeHost(),
      sendToTerminalPane: async (paneKey) => {
        sentPanes.push(paneKey)
        return true
      }
    }
    const part = new VoiceSecretaryPart(host)
    try {
      part.registerCall({
        callId: 'call_auth_1',
        voiceSessionId: 'vs_1',
        target: { paneKey: 'pane-authoritative' }
      })
      // Client attempts to supply a spoofed paneKey in executeTool -> server uses registered paneKey!
      await part.executeTool({
        callId: 'call_auth_1',
        toolCallId: 'tc_1',
        name: 'send_to_main_agent',
        argumentsJson: JSON.stringify({ instruction: '继续推进构建' }),
        target: { paneKey: 'pane-spoofed' }
      })
      expect(sentPanes).toEqual(['pane-authoritative'])
    } finally {
      part.dispose()
    }
  })
})
