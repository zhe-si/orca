import { randomUUID } from 'node:crypto'
import {
  DEFAULT_SWITCHBOARD_CONFIG,
  injectVoiceSessionContext,
  type ButlerVoiceIncomingCallEvent,
  type ButlerVoiceMissedCallCard,
  type ButlerVoicePlaceOutboundCallInput,
  type ButlerVoicePlaceOutboundCallResult,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceScheduledCallback,
  type ButlerVoiceSwitchboardAgendaItem,
  type ButlerVoiceSwitchboardConfig
} from '../../packages/butler-voice/src'
import { resolveButlerVoiceClientAuth } from './gateway-config-store'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'
import {
  DEFAULT_OVERDUE_STARTUP_DELAY_MS,
  EXPIRED_CALLBACK_GRACE_MS,
  MAX_SETTIMEOUT_MS,
  buildIncomingCallEvent,
  buildMissedCallCard,
  buildNotificationAgendaItem,
  buildScheduledCallbackRecord,
  injectAgendaIntoActiveVoiceSession,
  isHighPriorityNotification,
  isInDndWindow,
  type ActiveCallLookup,
  type ScheduleCallbackInput,
  type SwitchboardDeliverySnapshot,
  type SwitchboardNotificationInput,
  type SwitchboardOptions
} from './switchboard-formatters'
import { runFireScheduledCallback, runPlaceOutboundCall } from './switchboard-outbound'
import {
  loadSwitchboardState,
  saveSwitchboardState,
  type PersistedSwitchboardState,
  type SubscribedTaskCall
} from './switchboard-store'

export {
  isInDndWindow,
  type ActiveCallLookup,
  type ScheduleCallbackInput,
  type SwitchboardDeliverySnapshot,
  type SwitchboardNotificationInput,
  type SwitchboardOptions
}

/**
 * Unified "Orca 秘书总机" switchboard:
 * - Passive notifications use strict 3-tier routing (desktopAway >= 2m, outside DND, 18s aggregation).
 * - Explicit `placeOutboundCall` defaults to immediate delivery bypassing DND/away/switchboard toggle,
 *   supports persisted `delaySeconds` callbacks, and reports exact device delivery receipts.
 */
export class ButlerVoiceSwitchboard {
  private readonly host: ButlerVoiceRuntimeHost
  private readonly emitEvent: (event: ButlerVoiceRuntimeEvent) => void
  private readonly getActiveCall: ActiveCallLookup
  private readonly getDeliverySnapshot?: () => SwitchboardDeliverySnapshot
  private readonly stateFilePath?: string
  private readonly now: () => number
  private readonly schedule: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  private readonly cancelTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly injectContext: typeof injectVoiceSessionContext
  private readonly readAuth: typeof resolveButlerVoiceClientAuth
  private readonly overdueStartupDelayMs: number

  private state: PersistedSwitchboardState = {
    config: { ...DEFAULT_SWITCHBOARD_CONFIG },
    scheduledCallbacks: [],
    subscribedTasks: []
  }
  private loaded = false
  private loadPromise: Promise<void> | null = null
  private disposed = false
  private desktopAway = false
  private desktopAwayQualified = false
  private desktopAwaySince: number | null = null
  private pendingAgenda: ButlerVoiceSwitchboardAgendaItem[] = []
  private aggregationTimer: ReturnType<typeof setTimeout> | null = null
  private ringingCall: ButlerVoiceIncomingCallEvent | null = null
  private ringTimer: ReturnType<typeof setTimeout> | null = null
  private callbackTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private callbackRetries = new Map<string, number>()

  constructor(options: SwitchboardOptions) {
    this.host = options.host
    this.emitEvent = options.emitEvent
    this.getActiveCall = options.getActiveCall
    this.getDeliverySnapshot = options.getDeliverySnapshot
    this.stateFilePath = options.stateFilePath
    this.now = options.now ?? (() => Date.now())
    this.schedule = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs))
    this.cancelTimer = options.cancelTimer ?? ((timer) => clearTimeout(timer))
    this.injectContext = options.injectContext ?? injectVoiceSessionContext
    this.readAuth = options.readAuth ?? resolveButlerVoiceClientAuth
    this.overdueStartupDelayMs = options.overdueStartupDelayMs ?? DEFAULT_OVERDUE_STARTUP_DELAY_MS
  }

  ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return Promise.resolve()
    }
    if (this.loadPromise) {
      return this.loadPromise
    }
    this.loadPromise = (async () => {
      const diskState = await loadSwitchboardState(this.stateFilePath)
      if (this.disposed) {
        return
      }
      const nowMs = this.now()
      const freshCallbacks: ButlerVoiceScheduledCallback[] = []
      let droppedExpired = false
      for (const cb of diskState.scheduledCallbacks) {
        if (nowMs - cb.fireAt > EXPIRED_CALLBACK_GRACE_MS) {
          droppedExpired = true
          console.warn(
            `[butler-voice] Dropping expired persisted callback ${cb.id} ("${cb.title}") overdue by ${Math.round((nowMs - cb.fireAt) / 60_000)}m`
          )
          continue
        }
        freshCallbacks.push(cb)
      }
      this.state = { ...diskState, scheduledCallbacks: freshCallbacks }
      this.loaded = true
      if (droppedExpired) {
        void saveSwitchboardState(this.state, this.stateFilePath).catch(() => undefined)
      }
      for (const cb of this.state.scheduledCallbacks) {
        const overdue = cb.fireAt <= nowMs
        this.armCallbackTimer(cb, overdue ? this.overdueStartupDelayMs : undefined)
      }
    })().finally(() => {
      this.loadPromise = null
    })
    return this.loadPromise
  }

  async getConfig(): Promise<ButlerVoiceSwitchboardConfig> {
    await this.ensureLoaded()
    return { ...this.state.config }
  }

  async saveConfig(
    patch: Partial<ButlerVoiceSwitchboardConfig>
  ): Promise<ButlerVoiceSwitchboardConfig> {
    await this.ensureLoaded()
    this.state = { ...this.state, config: { ...this.state.config, ...patch } }
    await saveSwitchboardState(this.state, this.stateFilePath)
    return { ...this.state.config }
  }

  reportDesktopAway(away: boolean, timestamp = this.now(), qualified = false): void {
    if (!away) {
      this.desktopAway = false
      this.desktopAwayQualified = false
      this.desktopAwaySince = null
      return
    }
    if (!this.desktopAway) {
      this.desktopAway = true
      this.desktopAwaySince = timestamp
    }
    if (qualified) {
      this.desktopAwayQualified = true
    }
  }

  isDesktopAwayEligible(nowMs = this.now()): boolean {
    const liveAway = this.host.isDesktopAway?.()
    if (liveAway !== undefined) {
      return liveAway
    }
    if (!this.desktopAway) {
      return false
    }
    if (this.desktopAwayQualified) {
      return true
    }
    return (
      this.desktopAwaySince !== null && nowMs - this.desktopAwaySince >= this.state.config.awayMinMs
    )
  }

  async handleNotification(
    event: SwitchboardNotificationInput
  ): Promise<'ignored' | 'injected' | 'queued'> {
    await this.ensureLoaded()
    if (event.type !== 'notification') {
      return 'ignored'
    }
    const nowMs = event.emittedAt ?? this.now()
    if (typeof event.desktopAway === 'boolean') {
      const priorPending =
        event.desktopAway &&
        this.desktopAway &&
        !this.desktopAwayQualified &&
        this.desktopAwaySince !== null &&
        nowMs - this.desktopAwaySince < this.state.config.awayMinMs
      this.reportDesktopAway(event.desktopAway, nowMs, event.desktopAway && !priorPending)
    }
    if (!this.state.config.enabled) {
      return 'ignored'
    }
    const matchedSub = this.consumeMatchingSubscription(event)
    if (!matchedSub && !isHighPriorityNotification(event)) {
      return 'ignored'
    }
    const agendaItem = buildNotificationAgendaItem(event, matchedSub, nowMs)
    if (this.getActiveCall()) {
      await this.injectAgendaIntoActiveCall(agendaItem)
      return 'injected'
    }
    if (!this.isDesktopAwayEligible(nowMs) || isInDndWindow(nowMs, this.state.config)) {
      return 'ignored'
    }
    this.enqueueP0Agenda(agendaItem)
    return 'queued'
  }

  async placeOutboundCall(
    input: ButlerVoicePlaceOutboundCallInput
  ): Promise<ButlerVoicePlaceOutboundCallResult> {
    await this.ensureLoaded()
    return runPlaceOutboundCall(input, {
      now: this.now,
      getConfig: () => this.state.config,
      isDesktopAwayEligible: (nowMs) => this.isDesktopAwayEligible(nowMs),
      getActiveCall: this.getActiveCall,
      readDeliverySnapshot: () => this.readDeliverySnapshot(),
      scheduleCallback: (cbInput) => this.scheduleCallback(cbInput),
      injectAgenda: (item) => this.injectAgendaIntoActiveCall(item),
      emitImmediate: (agenda, greetingOverride, nowMs) =>
        this.emitIncomingCallImmediate(agenda, greetingOverride, nowMs)
    })
  }

  async subscribeTaskCall(input: {
    label: string
    sessionId?: string
    worktreeId?: string
    attentionKey?: string
  }): Promise<SubscribedTaskCall> {
    await this.ensureLoaded()
    const entry: SubscribedTaskCall = {
      id: `sub_${randomUUID().slice(0, 8)}`,
      label: input.label.trim() || '订阅任务急报',
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
      ...(input.attentionKey ? { attentionKey: input.attentionKey } : {}),
      createdAt: this.now()
    }
    this.state.subscribedTasks.push(entry)
    await saveSwitchboardState(this.state, this.stateFilePath)
    return entry
  }

  async scheduleCallback(input: ScheduleCallbackInput): Promise<ButlerVoiceScheduledCallback> {
    await this.ensureLoaded()
    const callback = buildScheduledCallbackRecord(input, this.now())
    if (callback.itemUid) {
      for (const existing of this.state.scheduledCallbacks) {
        if (existing.itemUid === callback.itemUid) {
          this.cancelCallbackTimer(existing.id)
        }
      }
    }
    this.state.scheduledCallbacks = [
      ...this.state.scheduledCallbacks.filter(
        (existing) => !callback.itemUid || existing.itemUid !== callback.itemUid
      ),
      callback
    ]
    await saveSwitchboardState(this.state, this.stateFilePath)
    this.armCallbackTimer(callback)
    return callback
  }

  answerIncomingCall(callId: string): ButlerVoiceIncomingCallEvent | null {
    if (!this.ringingCall || this.ringingCall.callId !== callId) {
      return null
    }
    const call = this.ringingCall
    this.clearRingState()
    this.emitEvent({ type: 'incoming-call-canceled', callId, reason: 'answered' })
    return call
  }

  declineIncomingCall(callId: string): ButlerVoiceMissedCallCard | null {
    if (!this.ringingCall || this.ringingCall.callId !== callId) {
      return null
    }
    return this.finishMissedRing('declined')
  }

  getRingingCall(): ButlerVoiceIncomingCallEvent | null {
    return this.ringingCall
  }

  listScheduledCallbacks(): ButlerVoiceScheduledCallback[] {
    return [...this.state.scheduledCallbacks]
  }

  dispose(): void {
    this.disposed = true
    if (this.aggregationTimer !== null) {
      this.cancelTimer(this.aggregationTimer)
      this.aggregationTimer = null
    }
    this.clearRingState()
    for (const timer of this.callbackTimers.values()) {
      this.cancelTimer(timer)
    }
    this.callbackTimers.clear()
    this.callbackRetries.clear()
  }

  private readDeliverySnapshot(): SwitchboardDeliverySnapshot {
    return (
      this.getDeliverySnapshot?.() ?? {
        signalingClientCount: 0,
        rpcSubscriberCount: 0,
        connectedDevices: []
      }
    )
  }

  private consumeMatchingSubscription(
    event: SwitchboardNotificationInput
  ): SubscribedTaskCall | null {
    const idx = this.state.subscribedTasks.findIndex(
      (sub) =>
        (sub.attentionKey && event.attentionKey && sub.attentionKey === event.attentionKey) ||
        (sub.worktreeId && event.worktreeId && sub.worktreeId === event.worktreeId)
    )
    if (idx === -1) {
      return null
    }
    const [matched] = this.state.subscribedTasks.splice(idx, 1)
    void saveSwitchboardState(this.state, this.stateFilePath).catch(() => undefined)
    return matched
  }

  private enqueueP0Agenda(item: ButlerVoiceSwitchboardAgendaItem): void {
    const duplicate = this.pendingAgenda.some(
      (existing) => existing.id === item.id || (item.itemUid && existing.itemUid === item.itemUid)
    )
    if (!duplicate) {
      this.pendingAgenda.push(item)
    }
    if (this.ringingCall || this.aggregationTimer !== null) {
      return
    }
    const delay = this.state.config.aggregationWindowMs
    if (delay <= 0) {
      this.flushPendingAgenda()
    } else {
      this.aggregationTimer = this.schedule(() => {
        this.aggregationTimer = null
        this.flushPendingAgenda()
      }, delay)
    }
  }

  private flushPendingAgenda(): void {
    if (this.disposed || this.pendingAgenda.length === 0) {
      return
    }
    const agenda = this.pendingAgenda
    this.pendingAgenda = []
    if (this.getActiveCall()) {
      for (const item of agenda) {
        void this.injectAgendaIntoActiveCall(item)
      }
      return
    }
    const nowMs = this.now()
    if (!this.isDesktopAwayEligible(nowMs) || isInDndWindow(nowMs, this.state.config)) {
      return
    }
    this.emitIncomingCallImmediate(agenda, undefined, nowMs)
  }

  private emitIncomingCallImmediate(
    agenda: ButlerVoiceSwitchboardAgendaItem[],
    greetingOverride?: string,
    nowMs = this.now()
  ): ButlerVoiceIncomingCallEvent {
    if (this.ringingCall) {
      const prevId = this.ringingCall.callId
      this.clearRingState()
      this.emitEvent({ type: 'incoming-call-canceled', callId: prevId, reason: 'superseded' })
    }
    const call = buildIncomingCallEvent(
      agenda,
      this.state.config.ringTimeoutMs,
      nowMs,
      greetingOverride
    )
    this.ringingCall = call
    this.emitEvent({ type: 'incoming-call', call })
    this.ringTimer = this.schedule(() => {
      this.ringTimer = null
      if (!this.disposed && this.ringingCall?.callId === call.callId) {
        this.finishMissedRing('no_answer')
      }
    }, call.ringTimeoutMs)
    return call
  }

  private finishMissedRing(reason: 'declined' | 'no_answer'): ButlerVoiceMissedCallCard | null {
    const call = this.ringingCall
    if (!call) {
      return null
    }
    this.clearRingState()
    this.emitEvent({ type: 'incoming-call-canceled', callId: call.callId, reason })
    const card = buildMissedCallCard(call, reason, this.now())
    this.emitEvent({ type: 'missed-call-card', card })
    return card
  }

  private clearRingState(): void {
    if (this.ringTimer !== null) {
      this.cancelTimer(this.ringTimer)
      this.ringTimer = null
    }
    this.ringingCall = null
  }

  private async injectAgendaIntoActiveCall(item: ButlerVoiceSwitchboardAgendaItem): Promise<void> {
    const active = this.getActiveCall()
    if (!active) {
      return
    }
    await injectAgendaIntoActiveVoiceSession({
      active,
      item,
      nowMs: this.now(),
      readAuth: this.readAuth,
      injectContext: this.injectContext,
      emitEvent: this.emitEvent
    })
  }

  private cancelCallbackTimer(callbackId: string): void {
    const prev = this.callbackTimers.get(callbackId)
    if (prev !== undefined) {
      this.cancelTimer(prev)
      this.callbackTimers.delete(callbackId)
    }
    this.callbackRetries.delete(callbackId)
  }

  private armCallbackTimer(callback: ButlerVoiceScheduledCallback, overrideDelayMs?: number): void {
    if (this.disposed) {
      return
    }
    const prev = this.callbackTimers.get(callback.id)
    if (prev !== undefined) {
      this.cancelTimer(prev)
    }
    const rawDelay = overrideDelayMs ?? Math.max(0, callback.fireAt - this.now())
    const delay = Math.min(Math.max(0, rawDelay), MAX_SETTIMEOUT_MS)
    const timer = this.schedule(() => {
      this.callbackTimers.delete(callback.id)
      void this.fireScheduledCallback(callback)
    }, delay)
    this.callbackTimers.set(callback.id, timer)
  }

  private removePersistedCallback(callbackId: string): void {
    this.callbackRetries.delete(callbackId)
    this.state.scheduledCallbacks = this.state.scheduledCallbacks.filter(
      (entry) => entry.id !== callbackId
    )
    void saveSwitchboardState(this.state, this.stateFilePath).catch(() => undefined)
  }

  private fireScheduledCallback(callback: ButlerVoiceScheduledCallback): Promise<void> {
    return runFireScheduledCallback(callback, {
      runtimeHost: this.host,
      isDisposed: () => this.disposed,
      hasScheduledCallback: (id) => this.state.scheduledCallbacks.some((entry) => entry.id === id),
      removePersistedCallback: (id) => this.removePersistedCallback(id),
      armCallbackTimer: (cb, delayMs) => this.armCallbackTimer(cb, delayMs),
      getRetryCount: (id) => this.callbackRetries.get(id) ?? 0,
      setRetryCount: (id, count) => this.callbackRetries.set(id, count),
      now: this.now,
      getConfig: () => this.state.config,
      isDesktopAwayEligible: (nowMs) => this.isDesktopAwayEligible(nowMs),
      getActiveCall: this.getActiveCall,
      getDeliverySnapshot: this.getDeliverySnapshot,
      injectAgenda: (item) => this.injectAgendaIntoActiveCall(item),
      emitImmediate: (agenda, greetingOverride, nowMs) =>
        this.emitIncomingCallImmediate(agenda, greetingOverride, nowMs),
      enqueueAgenda: (item) => this.enqueueP0Agenda(item)
    })
  }
}
