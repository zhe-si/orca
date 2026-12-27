import { randomUUID } from 'node:crypto'
import {
  DEFAULT_SWITCHBOARD_CONFIG,
  injectVoiceSessionContext,
  type ButlerVoiceIncomingCallEvent,
  type ButlerVoiceMissedCallCard,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceScheduledCallback,
  type ButlerVoiceSessionTarget,
  type ButlerVoiceSwitchboardAgendaItem,
  type ButlerVoiceSwitchboardConfig
} from '../../packages/butler-voice/src'
import { resolveButlerVoiceClientAuth } from './gateway-config-store'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'
import {
  SWITCHBOARD_CALLER_NAME,
  buildAgendaGreeting,
  buildAgendaHeadline,
  buildInjectedAgendaCard,
  isHighPriorityNotification,
  isInDndWindow
} from './switchboard-formatters'
import {
  loadSwitchboardState,
  saveSwitchboardState,
  type PersistedSwitchboardState,
  type SubscribedTaskCall
} from './switchboard-store'

export { isInDndWindow }

export type SwitchboardNotificationInput = {
  type: 'notification' | 'dismiss'
  desktopAway?: boolean
  emittedAt?: number
  source?: string
  title?: string
  body?: string
  worktreeId?: string
  paneKey?: string
  notificationId?: string
  agentState?: string
  attentionKey?: string
}

export type ActiveCallLookup = () => {
  callId: string
  voiceSessionId: string
  target: ButlerVoiceSessionTarget
} | null

export type SwitchboardOptions = {
  host: ButlerVoiceRuntimeHost
  emitEvent: (event: ButlerVoiceRuntimeEvent) => void
  getActiveCall: ActiveCallLookup
  stateFilePath?: string
  now?: () => number
  schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  cancelTimer?: (timer: ReturnType<typeof setTimeout>) => void
  injectContext?: typeof injectVoiceSessionContext
  readAuth?: typeof resolveButlerVoiceClientAuth
}

/**
 * Unified "Orca 秘书总机" switchboard:
 * - Strict 3-tier routing: only rings phone for P0 items when desktopAway >= 2min AND outside DND.
 * - Aggregates concurrent multi-bot P0 alerts within 15-20s window into one call.
 * - Injects new P0 alerts into an active call via HTTP `/inject` (never rings a second time).
 * - Never redials on decline or 25s no-answer; posts a concise missed-call card instead.
 * - Persists `snooze` scheduled callbacks and auto-cancels if boss resolves the item before fireAt.
 */
export class ButlerVoiceSwitchboard {
  private readonly host: ButlerVoiceRuntimeHost
  private readonly emitEvent: (event: ButlerVoiceRuntimeEvent) => void
  private readonly getActiveCall: ActiveCallLookup
  private readonly stateFilePath?: string
  private readonly now: () => number
  private readonly schedule: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  private readonly cancelTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly injectContext: typeof injectVoiceSessionContext
  private readonly readAuth: typeof resolveButlerVoiceClientAuth

  private state: PersistedSwitchboardState = {
    config: { ...DEFAULT_SWITCHBOARD_CONFIG },
    scheduledCallbacks: [],
    subscribedTasks: []
  }
  private loaded = false
  private desktopAway = false
  private desktopAwayQualified = false
  private desktopAwaySince: number | null = null
  private pendingAgenda: ButlerVoiceSwitchboardAgendaItem[] = []
  private aggregationTimer: ReturnType<typeof setTimeout> | null = null
  private ringingCall: ButlerVoiceIncomingCallEvent | null = null
  private ringTimer: ReturnType<typeof setTimeout> | null = null
  private callbackTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(options: SwitchboardOptions) {
    this.host = options.host
    this.emitEvent = options.emitEvent
    this.getActiveCall = options.getActiveCall
    this.stateFilePath = options.stateFilePath
    this.now = options.now ?? (() => Date.now())
    this.schedule = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs))
    this.cancelTimer = options.cancelTimer ?? ((timer) => clearTimeout(timer))
    this.injectContext = options.injectContext ?? injectVoiceSessionContext
    this.readAuth = options.readAuth ?? resolveButlerVoiceClientAuth
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return
    }
    this.state = await loadSwitchboardState(this.stateFilePath)
    this.loaded = true
    this.armAllPersistedCallbacks()
  }

  async getConfig(): Promise<ButlerVoiceSwitchboardConfig> {
    await this.ensureLoaded()
    return { ...this.state.config }
  }

  async saveConfig(
    patch: Partial<ButlerVoiceSwitchboardConfig>
  ): Promise<ButlerVoiceSwitchboardConfig> {
    await this.ensureLoaded()
    this.state = {
      ...this.state,
      config: { ...this.state.config, ...patch }
    }
    await saveSwitchboardState(this.state, this.stateFilePath)
    return { ...this.state.config }
  }

  /** Tracks desktop presence transitions so P0 calls only fire when away >= awayMinMs or pre-qualified by host. */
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
    if (liveAway === false) {
      return false
    }
    if (liveAway === true) {
      return true
    }
    if (!this.desktopAway) {
      return false
    }
    if (this.desktopAwayQualified) {
      return true
    }
    if (this.desktopAwaySince === null) {
      return false
    }
    return nowMs - this.desktopAwaySince >= this.state.config.awayMinMs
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
      // Orca's notification controller sets desktopAway=true only when already idle >= 180s or locked,
      // unless a prior un-qualified local timer is still counting toward awayMinMs.
      const priorLocalTimerPending =
        event.desktopAway &&
        this.desktopAway &&
        !this.desktopAwayQualified &&
        this.desktopAwaySince !== null &&
        nowMs - this.desktopAwaySince < this.state.config.awayMinMs
      this.reportDesktopAway(event.desktopAway, nowMs, event.desktopAway && !priorLocalTimerPending)
    }
    if (!this.state.config.enabled) {
      return 'ignored'
    }

    const matchedSub = this.consumeMatchingSubscription(event)
    const isNeedsYou = isHighPriorityNotification(event)
    if (!matchedSub && !isNeedsYou) {
      return 'ignored'
    }

    const agendaItem: ButlerVoiceSwitchboardAgendaItem = {
      id: event.notificationId || event.attentionKey || `p0_${randomUUID().slice(0, 8)}`,
      source: matchedSub ? 'subscribed_task' : 'needs_you',
      priority: 'P0',
      worktreeId: event.worktreeId,
      title: matchedSub ? matchedSub.label : event.title || '待拍板事项',
      summary: event.body || '',
      createdAt: nowMs
    }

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

  async scheduleCallback(input: {
    itemUid?: string
    itemRef?: string
    botId?: string
    title: string
    reason: string
    fireAt: number
  }): Promise<ButlerVoiceScheduledCallback> {
    await this.ensureLoaded()
    const callback: ButlerVoiceScheduledCallback = {
      id: `cb_${randomUUID().slice(0, 8)}`,
      ...(input.itemUid ? { itemUid: input.itemUid } : {}),
      ...(input.itemRef ? { itemRef: input.itemRef } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      title: input.title,
      reason: input.reason,
      fireAt: input.fireAt,
      createdAt: this.now()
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
    if (this.aggregationTimer !== null) {
      this.cancelTimer(this.aggregationTimer)
      this.aggregationTimer = null
    }
    this.clearRingState()
    for (const timer of this.callbackTimers.values()) {
      this.cancelTimer(timer)
    }
    this.callbackTimers.clear()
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
    if (this.ringingCall) {
      return
    }
    if (this.aggregationTimer === null) {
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
  }

  private flushPendingAgenda(): void {
    if (this.pendingAgenda.length === 0) {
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

    const first = agenda[0]
    const call: ButlerVoiceIncomingCallEvent = {
      callId: `ring_${randomUUID().slice(0, 10)}`,
      callerDisplayName: SWITCHBOARD_CALLER_NAME,
      headline: buildAgendaHeadline(agenda),
      greeting: buildAgendaGreeting(agenda),
      agenda,
      ringTimeoutMs: this.state.config.ringTimeoutMs,
      target: {
        worktreeId: first.worktreeId,
        sessionId: first.sessionId,
        botId: first.botId,
        label: SWITCHBOARD_CALLER_NAME
      },
      createdAt: nowMs
    }
    this.ringingCall = call
    this.emitEvent({ type: 'incoming-call', call })
    this.ringTimer = this.schedule(() => {
      this.ringTimer = null
      if (this.ringingCall?.callId === call.callId) {
        this.finishMissedRing('no_answer')
      }
    }, call.ringTimeoutMs)
  }

  private finishMissedRing(reason: 'declined' | 'no_answer'): ButlerVoiceMissedCallCard | null {
    const call = this.ringingCall
    if (!call) {
      return null
    }
    this.clearRingState()
    this.emitEvent({ type: 'incoming-call-canceled', callId: call.callId, reason })
    const card: ButlerVoiceMissedCallCard = {
      callId: call.callId,
      reason,
      headline: call.headline,
      agendaCount: call.agenda.length,
      summary: call.agenda.map((entry) => entry.title).join('；'),
      target: call.target,
      createdAt: this.now()
    }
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
    const text = `【总机新进急报 · ${item.title}】${item.summary || '需要老板拍板，请在聊完当前话题后顺口汇报。'}`
    try {
      const auth = await this.readAuth()
      await this.injectContext({
        gatewayUrl: auth.gatewayUrl,
        apiKey: auth.apiKey,
        sessionId: active.voiceSessionId,
        text
      })
    } catch {
      // Non-fatal: still push companion card to UI even if gateway inject fails.
    }
    const card = buildInjectedAgendaCard(item, this.now())
    this.emitEvent({ type: 'companion-card', callId: active.callId, card })
  }

  private armAllPersistedCallbacks(): void {
    for (const cb of this.state.scheduledCallbacks) {
      this.armCallbackTimer(cb)
    }
  }

  private armCallbackTimer(callback: ButlerVoiceScheduledCallback): void {
    const prev = this.callbackTimers.get(callback.id)
    if (prev !== undefined) {
      this.cancelTimer(prev)
    }
    const delay = Math.max(0, callback.fireAt - this.now())
    const timer = this.schedule(() => {
      this.callbackTimers.delete(callback.id)
      void this.fireScheduledCallback(callback)
    }, delay)
    this.callbackTimers.set(callback.id, timer)
  }

  private async fireScheduledCallback(callback: ButlerVoiceScheduledCallback): Promise<void> {
    this.state.scheduledCallbacks = this.state.scheduledCallbacks.filter(
      (entry) => entry.id !== callback.id
    )
    void saveSwitchboardState(this.state, this.stateFilePath).catch(() => undefined)

    const lookupRef = callback.itemUid ?? callback.itemRef
    if (lookupRef) {
      try {
        const item = await this.host.getBotItem(lookupRef)
        if (!item || item.status === 'done' || item.status === 'canceled') {
          return
        }
      } catch {
        // Proceed if lookup fails transiently.
      }
    }

    const agendaItem: ButlerVoiceSwitchboardAgendaItem = {
      id: callback.id,
      source: 'scheduled_callback',
      priority: 'P0',
      botId: callback.botId,
      itemUid: callback.itemUid,
      title: callback.title,
      summary: callback.reason || '按你预约的时间再次提醒确认。',
      createdAt: this.now()
    }

    if (this.getActiveCall()) {
      await this.injectAgendaIntoActiveCall(agendaItem)
      return
    }
    const nowMs = this.now()
    if (
      !this.state.config.enabled ||
      !this.isDesktopAwayEligible(nowMs) ||
      isInDndWindow(nowMs, this.state.config)
    ) {
      return
    }
    this.enqueueP0Agenda(agendaItem)
  }
}
