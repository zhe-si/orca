import { mkdtemp, rm } from 'node:fs/promises'
import type { NetworkInterfaceInfo } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ButlerVoiceRuntimeEvent } from '../../packages/butler-voice/src'
import type { ButlerVoiceBotItemSummary, ButlerVoiceRuntimeHost } from './runtime-host-contract'
import { ButlerVoiceSignalingServer, discoverSignalingHosts } from './signaling-server'
import { ButlerVoiceSwitchboard } from './switchboard'
import {
  flushSwitchboardStateWrites,
  loadSwitchboardState,
  saveSwitchboardState
} from './switchboard-store'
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

function makeHost(
  isDesktopAway?: () => boolean | undefined,
  items: ButlerVoiceBotItemSummary[] = []
): ButlerVoiceRuntimeHost {
  return {
    getSettingsAccess: () => null,
    ...(isDesktopAway ? { isDesktopAway } : {}),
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
    addBotItem: async () => ({ uid: 'new', number: 1 }),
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

function makeNic(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:11:22:33:44:55',
    internal,
    cidr: `${address}/24`
  }
}

function localTime(hour: number, minute: number): number {
  return new Date(2026, 11, 28, hour, minute, 0, 0).getTime()
}

describe('ButlerVoiceSwitchboard.placeOutboundCall explicit calling & persisted callbacks', () => {
  it('bypasses 00:53 DND, boss-at-desktop, and disabled switchboard toggle with zero aggregation delay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-outbound-bypass-'))
    tempDirs.push(dir)
    const events: ButlerVoiceRuntimeEvent[] = []
    const at0053 = localTime(0, 53)

    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(
        () => false,
        [{ uid: 'item-same-1', number: 1, title: '新提醒', status: 'needs_you', lastEventId: 1 }]
      ),
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => null,
      getDeliverySnapshot: () => ({
        signalingClientCount: 1,
        rpcSubscriberCount: 0,
        connectedDevices: [
          {
            id: 'sig_1',
            remoteAddress: '10.66.66.4',
            connectedAt: at0053 - 10_000,
            deviceName: 'OnePlus PJZ110'
          }
        ]
      }),
      stateFilePath: join(dir, 'switchboard.json'),
      now: () => at0053
    })

    // Turn passive switchboard OFF and keep 18s aggregation window enabled.
    await sb.saveConfig({ enabled: false, aggregationWindowMs: 18_000 })

    const receipt = await sb.placeOutboundCall({
      title: '凌晨 00:53 紧急测试来电',
      reason: '验证显式拨号穿透勿扰、人在电脑前和总机关停状态',
      greeting: '老板，这是 00:53 穿透勿扰的显式来电测试。',
      sessionId: 'sess_explicit'
    })

    expect(receipt.ok).toBe(true)
    expect(receipt.status).toBe('ringing')
    expect(receipt.callId).toMatch(/^ring_/)
    expect(receipt.signalingClientCount).toBe(1)
    expect(receipt.rpcSubscriberCount).toBe(0)
    expect(receipt.connectedDevices).toHaveLength(1)
    expect(receipt.warning).toBeUndefined()

    // Emitted IMMEDIATELY with zero aggregation wait.
    const calls = events.filter((e) => e.type === 'incoming-call')
    expect(calls).toHaveLength(1)
    if (calls[0].type === 'incoming-call') {
      expect(calls[0].call.callId).toBe(receipt.callId)
      expect(calls[0].call.greeting).toBe('老板，这是 00:53 穿透勿扰的显式来电测试。')
      expect(calls[0].call.target.sessionId).toBe('sess_explicit')
    }
    sb.dispose()
  })

  it('returns an explicit failure (never silent success) when zero signaling and zero RPC devices are connected', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-outbound-nodev-'))
    tempDirs.push(dir)
    const events: ButlerVoiceRuntimeEvent[] = []

    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(
        () => false,
        [{ uid: 'item-same-1', number: 1, title: '新提醒', status: 'needs_you', lastEventId: 1 }]
      ),
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => null,
      getDeliverySnapshot: () => ({
        signalingClientCount: 0,
        rpcSubscriberCount: 0,
        connectedDevices: []
      }),
      stateFilePath: join(dir, 'switchboard.json'),
      now: () => localTime(0, 53)
    })

    const receipt = await sb.placeOutboundCall({
      title: '测试无人在线报错',
      reason: '验证 0 设备连接绝不静默成功'
    })

    expect(receipt.ok).toBe(false)
    expect(receipt.status).toBe('no_device')
    expect(receipt.callId).toBe('')
    expect(receipt.signalingClientCount).toBe(0)
    expect(receipt.rpcSubscriberCount).toBe(0)
    expect(receipt.error).toContain('当前没有手机连上秘书来电通道')
    expect(events).toHaveLength(0)
    sb.dispose()
  })

  it('warns when only foreground RPC is connected without native background signaling', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-outbound-fgonly-'))
    tempDirs.push(dir)
    const events: ButlerVoiceRuntimeEvent[] = []

    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(
        () => false,
        [{ uid: 'item-same-1', number: 1, title: '新提醒', status: 'needs_you', lastEventId: 1 }]
      ),
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => null,
      getDeliverySnapshot: () => ({
        signalingClientCount: 0,
        rpcSubscriberCount: 1,
        connectedDevices: []
      }),
      stateFilePath: join(dir, 'switchboard.json'),
      now: () => localTime(10, 0)
    })

    const receipt = await sb.placeOutboundCall({
      title: '仅前台测试',
      reason: '测试前台警告'
    })

    expect(receipt.ok).toBe(true)
    expect(receipt.status).toBe('ringing')
    expect(receipt.warning).toContain('后台来电保活尚未连接')
    expect(events.filter((e) => e.type === 'incoming-call')).toHaveLength(1)
    sb.dispose()
  })

  it('persists delaySeconds callbacks with bypass flags across restart and rings on time at 00:53', async () => {
    vi.useFakeTimers()
    const dir = await mkdtemp(join(tmpdir(), 'orca-outbound-delay-'))
    tempDirs.push(dir)
    const stateFile = join(dir, 'switchboard.json')
    let clock = localTime(0, 50)

    // Process 1: schedule a 180s callback at 00:50 -> fires at 00:53 (inside DND, boss at desk, switchboard disabled).
    const sb1 = new ButlerVoiceSwitchboard({
      host: makeHost(() => false),
      emitEvent: () => undefined,
      getActiveCall: () => null,
      getDeliverySnapshot: () => ({
        signalingClientCount: 1,
        rpcSubscriberCount: 0,
        connectedDevices: []
      }),
      stateFilePath: stateFile,
      now: () => clock
    })
    await sb1.saveConfig({ enabled: false, aggregationWindowMs: 18_000 })

    const scheduled = await sb1.placeOutboundCall({
      title: '3 分钟后回拨确认',
      reason: '验证重启恢复与 00:53 穿透勿扰准点振铃',
      greeting: '老板，3 分钟到了，准点给您回拨。',
      delaySeconds: 180,
      sessionId: 'sess_cb'
    })

    expect(scheduled.ok).toBe(true)
    expect(scheduled.status).toBe('scheduled')
    expect(scheduled.scheduledForMs).toBe(clock + 180_000)
    expect(sb1.listScheduledCallbacks()).toHaveLength(1)
    expect(sb1.listScheduledCallbacks()[0].bypassDnd).toBe(true)
    expect(sb1.listScheduledCallbacks()[0].bypassDesktopAway).toBe(true)
    expect(sb1.listScheduledCallbacks()[0].bypassSwitchboardDisabled).toBe(true)
    sb1.dispose()

    // Process 2 (simulated restart 60s later at 00:51): reload persisted state & advance remaining 120s to 00:53.
    clock += 60_000
    const eventsAfterRestart: ButlerVoiceRuntimeEvent[] = []
    const sb2 = new ButlerVoiceSwitchboard({
      host: makeHost(() => false),
      emitEvent: (ev) => eventsAfterRestart.push(ev),
      getActiveCall: () => null,
      getDeliverySnapshot: () => ({
        signalingClientCount: 1,
        rpcSubscriberCount: 0,
        connectedDevices: []
      }),
      stateFilePath: stateFile,
      now: () => clock
    })
    await sb2.ensureLoaded()
    expect(sb2.listScheduledCallbacks()).toHaveLength(1)

    clock += 120_000
    await vi.advanceTimersByTimeAsync(120_000)

    const calls = eventsAfterRestart.filter((e) => e.type === 'incoming-call')
    expect(calls).toHaveLength(1)
    if (calls[0].type === 'incoming-call') {
      expect(calls[0].call.headline).toBe('3 分钟后回拨确认')
      expect(calls[0].call.greeting).toBe('老板，3 分钟到了，准点给您回拨。')
      expect(calls[0].call.target.sessionId).toBe('sess_cb')
    }
    sb2.dispose()
  })

  it('exposes schedule_callback and place_call to in-call voice tools', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-outbound-tool-'))
    tempDirs.push(dir)
    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(
        () => false,
        [{ uid: 'item-same-1', number: 1, title: '新提醒', status: 'needs_you', lastEventId: 1 }]
      ),
      emitEvent: () => undefined,
      getActiveCall: () => null,
      getDeliverySnapshot: () => ({
        signalingClientCount: 1,
        rpcSubscriberCount: 0,
        connectedDevices: []
      }),
      stateFilePath: join(dir, 'switchboard.json'),
      now: () => localTime(1, 0)
    })

    const res = await executeButlerVoiceTool(
      'tc_cb_1',
      'schedule_callback',
      JSON.stringify({ title: '提醒看部署结果', reason: '5分钟后再打', delayMinutes: 5 }),
      {
        host: makeHost(),
        callId: 'c_live',
        target: { sessionId: 's_1' },
        emitEvent: () => undefined,
        placeOutboundCall: (input) => sb.placeOutboundCall(input)
      }
    )

    expect(res.ok).toBe(true)
    expect(res.record.mutated).toBe(true)
    expect(res.output).toContain('"status":"scheduled"')
    expect(sb.listScheduledCallbacks()).toHaveLength(1)

    // Absurd delay (>24.85 days) is clamped to 7 days max to prevent 32-bit setTimeout overflow.
    const clampedRes = await executeButlerVoiceTool(
      'tc_cb_clamp',
      'schedule_callback',
      JSON.stringify({ title: '超长延迟上限验证', delaySeconds: 99_999_999 }),
      {
        host: makeHost(),
        callId: 'c_live',
        target: { sessionId: 's_1' },
        emitEvent: () => undefined,
        placeOutboundCall: (input) => sb.placeOutboundCall(input)
      }
    )
    expect(clampedRes.ok).toBe(true)
    const clampedEntry = sb.listScheduledCallbacks().find((c) => c.title === '超长延迟上限验证')
    expect(clampedEntry).toBeDefined()
    expect(clampedEntry!.fireAt - localTime(1, 0)).toBe(7 * 24 * 3600 * 1000)
    sb.dispose()
  })

  it('cancels replaced itemUid timer, guards clock rollback, drops stale callbacks, and retries overdue on 0 devices', async () => {
    vi.useFakeTimers()
    const dir = await mkdtemp(join(tmpdir(), 'orca-outbound-robust-'))
    tempDirs.push(dir)
    const stateFile = join(dir, 'switchboard.json')
    let clock = localTime(10, 0)
    let connected = 1
    const events: ButlerVoiceRuntimeEvent[] = []

    const sb = new ButlerVoiceSwitchboard({
      host: makeHost(
        () => false,
        [{ uid: 'item-same-1', number: 1, title: '新提醒', status: 'needs_you', lastEventId: 1 }]
      ),
      emitEvent: (ev) => events.push(ev),
      getActiveCall: () => null,
      getDeliverySnapshot: () => ({
        signalingClientCount: connected,
        rpcSubscriberCount: 0,
        connectedDevices: []
      }),
      stateFilePath: stateFile,
      now: () => clock,
      overdueStartupDelayMs: 5_000
    })

    // Schedule two callbacks for the same itemUid: old timer MUST be canceled (never duplicate-ring).
    await sb.scheduleCallback({
      itemUid: 'item-same-1',
      title: '旧提醒',
      reason: '10s',
      fireAt: clock + 10_000,
      bypassDnd: true,
      bypassDesktopAway: true,
      bypassSwitchboardDisabled: true
    })
    await sb.scheduleCallback({
      itemUid: 'item-same-1',
      title: '新提醒',
      reason: '30s',
      fireAt: clock + 30_000,
      bypassDnd: true,
      bypassDesktopAway: true,
      bypassSwitchboardDisabled: true
    })

    // Advance 10s: old timer must NOT fire.
    clock += 10_000
    await vi.advanceTimersByTimeAsync(10_000)
    expect(events.filter((e) => e.type === 'incoming-call')).toHaveLength(0)

    // Simulate clock rollback by 15s when the 30s timer wakes up: must re-arm, NOT fire early!
    clock = localTime(10, 0) + 15_000
    await vi.advanceTimersByTimeAsync(20_000)
    expect(events.filter((e) => e.type === 'incoming-call')).toHaveLength(0)

    // Now advance real clock past original fireAt (10:00:30): fires cleanly once!
    clock = localTime(10, 0) + 30_000
    await vi.advanceTimersByTimeAsync(15_000)
    const firedCalls = events.filter((e) => e.type === 'incoming-call')
    expect(firedCalls).toHaveLength(1)
    if (firedCalls[0].type === 'incoming-call') {
      expect(firedCalls[0].call.headline).toBe('新提醒')
    }
    sb.dispose()

    // Restart recovery: drop callback overdue >30m; keep callback overdue 2m and defer while 0 devices until phone connects.
    const restartClock = localTime(14, 0)
    await saveSwitchboardState(
      {
        config: {
          enabled: true,
          awayMinMs: 120_000,
          aggregationWindowMs: 0,
          ringTimeoutMs: 25_000,
          dndStartHour: 23,
          dndStartMinute: 0,
          dndEndHour: 8,
          dndEndMinute: 30,
          silenceTimeoutMs: 90_000,
          silenceConfirmMs: 15_000
        },
        scheduledCallbacks: [
          {
            id: 'cb_ancient',
            title: '3小时前过期提醒',
            reason: 'stale',
            fireAt: restartClock - 3 * 3600_000,
            createdAt: restartClock - 4 * 3600_000,
            bypassDnd: true,
            bypassDesktopAway: true,
            bypassSwitchboardDisabled: true
          },
          {
            id: 'cb_grace',
            title: '2分钟前刚到期提醒',
            reason: 'within-grace',
            fireAt: restartClock - 2 * 60_000,
            createdAt: restartClock - 10 * 60_000,
            bypassDnd: true,
            bypassDesktopAway: true,
            bypassSwitchboardDisabled: true
          }
        ],
        subscribedTasks: []
      },
      stateFile
    )

    clock = restartClock
    connected = 0
    const restartEvents: ButlerVoiceRuntimeEvent[] = []
    const sbRestart = new ButlerVoiceSwitchboard({
      host: makeHost(() => false),
      emitEvent: (ev) => restartEvents.push(ev),
      getActiveCall: () => null,
      getDeliverySnapshot: () => ({
        signalingClientCount: connected,
        rpcSubscriberCount: 0,
        connectedDevices: []
      }),
      stateFilePath: stateFile,
      now: () => clock,
      overdueStartupDelayMs: 5_000
    })

    // Concurrent ensureLoaded() shares single loadPromise without corrupting callbacks.
    await Promise.all([sbRestart.ensureLoaded(), sbRestart.ensureLoaded()])
    expect(sbRestart.listScheduledCallbacks().map((c) => c.id)).toEqual(['cb_grace'])

    // 5s startup grace elapses with 0 connected phones -> defers instead of silently dropping!
    clock += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(restartEvents.filter((e) => e.type === 'incoming-call')).toHaveLength(0)
    expect(sbRestart.listScheduledCallbacks().map((c) => c.id)).toEqual(['cb_grace'])

    // Phone reconnects before the 10s retry -> callback fires cleanly!
    connected = 1
    clock += 10_000
    await vi.advanceTimersByTimeAsync(10_000)
    const recovered = restartEvents.filter((e) => e.type === 'incoming-call')
    expect(recovered).toHaveLength(1)
    if (recovered[0].type === 'incoming-call') {
      expect(recovered[0].call.headline).toBe('2分钟前刚到期提醒')
    }
    sbRestart.dispose()
  })

  it('serializes concurrent saveSwitchboardState writes atomically without corrupting JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-sb-atomic-'))
    tempDirs.push(dir)
    const stateFile = join(dir, 'switchboard.json')
    const baseConfig = {
      enabled: true,
      awayMinMs: 120_000,
      aggregationWindowMs: 18_000,
      ringTimeoutMs: 25_000,
      dndStartHour: 23,
      dndStartMinute: 0,
      dndEndHour: 8,
      dndEndMinute: 30,
      silenceTimeoutMs: 90_000,
      silenceConfirmMs: 15_000
    }
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        saveSwitchboardState(
          {
            config: { ...baseConfig, dndEndMinute: idx },
            scheduledCallbacks: [],
            subscribedTasks: []
          },
          stateFile
        )
      )
    )
    const loaded = await loadSwitchboardState(stateFile)
    expect(loaded.config.dndEndMinute).toBe(9)
  })

  it('excludes desktop handoff subscribers from mobile rpcSubscriberCount in VoiceSecretaryPart', async () => {
    const part = new VoiceSecretaryPart(makeHost(() => false))
    try {
      const unsubDesktop = part.subscribeEvents(() => undefined, { receivesIncomingCalls: false })
      expect(part.getSignalingStatus().rpcSubscriberCount).toBe(0)

      const noPhone = await part.placeOutboundCall({
        title: '仅桌面打开时试拨',
        reason: '桌面不应被误算作可振铃手机'
      })
      expect(noPhone.ok).toBe(false)
      expect(noPhone.status).toBe('no_device')
      expect(noPhone.rpcSubscriberCount).toBe(0)

      const unsubMobile = part.subscribeEvents(() => undefined, { receivesIncomingCalls: true })
      expect(part.getSignalingStatus().rpcSubscriberCount).toBe(1)
      unsubMobile()
      unsubDesktop()
    } finally {
      part.dispose()
    }
  })
})

describe('ButlerVoiceSignalingServer WireGuard 10.66.x preference, fallbackUrls & live device tracking', () => {
  it('prefers macOS utun WireGuard 10.66.66.x over LAN/virtual bridges and returns ordered fallbackUrls', () => {
    const macIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      lo0: [makeNic('127.0.0.1', true)],
      bridge100: [makeNic('192.168.64.1')],
      en0: [makeNic('192.168.1.28')],
      utun4: [makeNic('10.66.66.2')],
      utun7: [makeNic('198.18.0.1')]
    }

    const hosts = discoverSignalingHosts(macIfaces, undefined)
    expect(hosts[0]).toBe('10.66.66.2')
    expect(hosts).toContain('192.168.1.28')
    // Clash FakeIP 198.18.0.1 is excluded; virtual bridge 192.168.64.1 is ranked after real LAN.
    expect(hosts).not.toContain('198.18.0.1')
    expect(hosts.indexOf('192.168.1.28')).toBeLessThan(hosts.indexOf('192.168.64.1'))

    // Explicit ORCA_VOICE_SIGNALING_HOST takes top priority while preserving auto-discovered fallbacks.
    const overridden = discoverSignalingHosts(macIfaces, '10.66.66.9')
    expect(overridden[0]).toBe('10.66.66.9')
    expect(overridden[1]).toBe('10.66.66.2')
    expect(overridden).toContain('192.168.1.28')
  })

  it('returns primaryUrl + fallbackUrls and tracks connected mobile devices & disconnect events live', async () => {
    const macIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      en0: [makeNic('192.168.1.28')],
      utun3: [makeNic('10.66.66.2')]
    }
    const changes: number[] = []
    const server = new ButlerVoiceSignalingServer({
      getNetworkInterfaces: () => macIfaces,
      getEnvHost: () => undefined,
      onClientsChanged: () => {
        changes.push(server.getConnectedClientCount())
      }
    })

    try {
      const creds = await server.getCredentials()
      expect(creds.primaryUrl).toBe(`ws://10.66.66.2:${creds.port}/v1/butler-voice/signaling`)
      expect(creds.fallbackUrl).toBe(`ws://192.168.1.28:${creds.port}/v1/butler-voice/signaling`)
      expect(creds.fallbackUrls).toEqual([
        `ws://192.168.1.28:${creds.port}/v1/butler-voice/signaling`
      ])

      const localUrl = `ws://127.0.0.1:${creds.port}/v1/butler-voice/signaling`
      const ws = new WebSocket(localUrl, {
        headers: {
          Authorization: creds.authHeader,
          'X-Orca-Device-Name': 'OnePlus PJZ110'
        }
      })

      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject)
        ws.once('message', (data) => {
          if (String(data).includes('signaling.ready')) {
            resolve()
          }
        })
      })

      expect(server.getConnectedClientCount()).toBe(1)
      expect(server.getConnectedDevices()[0]?.deviceName).toBe('OnePlus PJZ110')
      expect(changes).toContain(1)

      ws.close()
      await vi.waitFor(() => {
        expect(server.getConnectedClientCount()).toBe(0)
      })
      expect(changes.at(-1)).toBe(0)
    } finally {
      server.dispose()
    }
  })

  it('evicts oldest duplicate connection for the same device instead of failing with HTTP 503', async () => {
    const server = new ButlerVoiceSignalingServer({
      getNetworkInterfaces: () => ({ en0: [makeNic('192.168.1.28')] }),
      getEnvHost: () => undefined
    })
    const sockets: WebSocket[] = []
    try {
      const creds = await server.getCredentials()
      const localUrl = `ws://127.0.0.1:${creds.port}/v1/butler-voice/signaling`
      // Open 9 connections from the same device (> MAX_SIGNALING_CLIENTS=8): 9th evicts oldest instead of 503.
      for (let i = 0; i < 9; i += 1) {
        const ws = new WebSocket(localUrl, {
          headers: {
            Authorization: creds.authHeader,
            'X-Orca-Device-Name': 'OnePlus PJZ110'
          }
        })
        sockets.push(ws)
        await new Promise<void>((resolve, reject) => {
          ws.once('error', reject)
          ws.once('message', (data) => {
            if (String(data).includes('signaling.ready')) {
              resolve()
            }
          })
        })
      }
      expect(server.getConnectedClientCount()).toBeLessThanOrEqual(8)
      expect(server.getConnectedClientCount()).toBeGreaterThan(0)
    } finally {
      for (const ws of sockets) {
        try {
          ws.close()
        } catch {
          // ignore
        }
      }
      server.dispose()
    }
  })
})
