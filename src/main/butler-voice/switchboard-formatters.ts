import { randomUUID } from 'node:crypto'
import { BUTLER_APP_DISPLAY_NAME } from '#shared/app-lifecycle/identity/butler-display-name'
import type {
  ButlerVoiceCompanionCard,
  ButlerVoiceConnectedDevice,
  ButlerVoiceIncomingCallEvent,
  ButlerVoiceMissedCallCard,
  ButlerVoicePlaceOutboundCallInput,
  ButlerVoiceRuntimeEvent,
  ButlerVoiceScheduledCallback,
  ButlerVoiceSessionTarget,
  ButlerVoiceSwitchboardAgendaItem,
  ButlerVoiceSwitchboardConfig,
  injectVoiceSessionContext
} from '../../packages/butler-voice/src'
import type { resolveButlerVoiceClientAuth } from './gateway-config-store'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'
import type { SubscribedTaskCall } from './switchboard-store'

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

export type SwitchboardDeliverySnapshot = {
  signalingClientCount: number
  rpcSubscriberCount: number
  connectedDevices: ButlerVoiceConnectedDevice[]
}

export type SwitchboardOptions = {
  host: ButlerVoiceRuntimeHost
  emitEvent: (event: ButlerVoiceRuntimeEvent) => void
  getActiveCall: ActiveCallLookup
  getDeliverySnapshot?: () => SwitchboardDeliverySnapshot
  stateFilePath?: string
  now?: () => number
  schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  cancelTimer?: (timer: ReturnType<typeof setTimeout>) => void
  injectContext?: typeof injectVoiceSessionContext
  readAuth?: typeof resolveButlerVoiceClientAuth
  /** Startup grace delay before firing overdue persisted callbacks (default 5_000ms). */
  overdueStartupDelayMs?: number
}

export const EXPIRED_CALLBACK_GRACE_MS = 30 * 60_000
export const MAX_SETTIMEOUT_MS = 2_000_000_000
export const DEFAULT_OVERDUE_STARTUP_DELAY_MS = 5_000
export const NO_DEVICE_CALLBACK_RETRY_DELAY_MS = 10_000
export const MAX_NO_DEVICE_CALLBACK_RETRIES = 3

export function buildNotificationAgendaItem(
  event: SwitchboardNotificationInput,
  matchedSub: SubscribedTaskCall | null,
  nowMs: number
): ButlerVoiceSwitchboardAgendaItem {
  return {
    id: event.notificationId || event.attentionKey || `p0_${randomUUID().slice(0, 8)}`,
    source: matchedSub ? 'subscribed_task' : 'needs_you',
    priority: 'P0',
    worktreeId: event.worktreeId,
    title: matchedSub ? matchedSub.label : event.title || '待拍板事项',
    summary: event.body || '',
    createdAt: nowMs
  }
}

export const SWITCHBOARD_CALLER_NAME = BUTLER_APP_DISPLAY_NAME

const HIGH_PRIORITY_PATTERNS = [
  /needs\s*you/i,
  /需要你/,
  /待拍板/,
  /待确认/,
  /审批/,
  /阻塞/,
  /blocked/i
]

/** Returns true if `timestamp` falls inside the configured local Do-Not-Disturb window. */
export function isInDndWindow(timestamp: number, config: ButlerVoiceSwitchboardConfig): boolean {
  const date = new Date(timestamp)
  const currentMinutes = date.getHours() * 60 + date.getMinutes()
  const startMinutes = config.dndStartHour * 60 + (config.dndStartMinute ?? 0)
  const endMinutes = config.dndEndHour * 60 + config.dndEndMinute
  if (startMinutes === endMinutes) {
    return false
  }
  if (startMinutes > endMinutes) {
    return currentMinutes >= startMinutes || currentMinutes < endMinutes
  }
  return currentMinutes >= startMinutes && currentMinutes < endMinutes
}

export function isHighPriorityNotification(input: {
  agentState?: string
  source?: string
  title?: string
  body?: string
}): boolean {
  if (input.agentState === 'blocked') {
    return true
  }
  if (input.source === 'plugin') {
    const combined = `${input.title ?? ''} ${input.body ?? ''}`
    return HIGH_PRIORITY_PATTERNS.some((pattern) => pattern.test(combined))
  }
  return false
}

export function buildAgendaGreeting(agenda: readonly ButlerVoiceSwitchboardAgendaItem[]): string {
  if (agenda.length === 1) {
    const item = agenda[0]
    const prefix = item.botName ? `${item.botName}这边` : ''
    const summaryPart = item.summary ? `${item.summary.slice(0, 60)}。` : ''
    if (item.source === 'outbound_call' || item.source === 'scheduled_callback') {
      return `老板，${item.title}。${summaryPart}现在方便聊两句吗？`
    }
    return `老板，${prefix}有件事需要你拍板：${item.title}。${summaryPart}你听下怎么定？`
  }
  const heads = agenda
    .slice(0, 3)
    .map(
      (entry, idx) => `第${idx + 1}件，${entry.botName ? `${entry.botName}的` : ''}${entry.title}`
    )
    .join('；')
  return `老板，刚汇总了 ${agenda.length} 件需要你拍板的事：${heads}。咱们先说第一件？`
}

export const NO_DEVICE_OUTBOUND_ERROR =
  '当前没有手机连上秘书来电通道，无法振铃。请确认手机端 Orca Butler 已配对本机、通知栏显示「语音秘书来电待命 · 已连接」，并检查电脑与手机网络互通。'

export const FOREGROUND_ONLY_OUTBOUND_WARNING =
  '当前手机仅前台在线，后台来电保活尚未连接；锁屏或切后台时可能无法响铃，建议在手机语音设置页重连来电保活通道。'

export const SCHEDULED_NO_DEVICE_WARNING =
  '定时回拨已保存，但当前没有手机连上后台来电保活通道；请确保到点前手机端 Orca Butler 保活状态为「已连接」。'

export function checkSwitchboardCallGates(
  nowMs: number,
  config: ButlerVoiceSwitchboardConfig,
  isDesktopAwayEligible: boolean,
  flags: { bypassDnd: boolean; bypassDesktopAway: boolean; bypassSwitchboardDisabled: boolean }
): string | null {
  if (!flags.bypassSwitchboardDisabled && !config.enabled) {
    return '秘书总机已关闭，且本次呼叫未开启穿透总机开关。'
  }
  if (!flags.bypassDesktopAway && !isDesktopAwayEligible) {
    return '当前检测到人在电脑前，且本次呼叫未开启穿透离桌状态。'
  }
  if (!flags.bypassDnd && isInDndWindow(nowMs, config)) {
    return '当前处于勿扰时段，且本次呼叫未开启穿透勿扰。'
  }
  return null
}

export function buildIncomingCallEvent(
  agenda: ButlerVoiceSwitchboardAgendaItem[],
  ringTimeoutMs: number,
  nowMs: number,
  greetingOverride?: string
): ButlerVoiceIncomingCallEvent {
  const first = agenda[0]
  return {
    callId: `ring_${randomUUID().slice(0, 10)}`,
    callerDisplayName: SWITCHBOARD_CALLER_NAME,
    headline: buildAgendaHeadline(agenda),
    greeting: greetingOverride || buildAgendaGreeting(agenda),
    agenda,
    ringTimeoutMs,
    target: {
      worktreeId: first.worktreeId,
      sessionId: first.sessionId,
      botId: first.botId,
      label: SWITCHBOARD_CALLER_NAME
    },
    createdAt: nowMs
  }
}

export function buildMissedCallCard(
  call: ButlerVoiceIncomingCallEvent,
  reason: 'declined' | 'no_answer',
  nowMs: number
): ButlerVoiceMissedCallCard {
  return {
    callId: call.callId,
    reason,
    headline: call.headline,
    agendaCount: call.agenda.length,
    summary: call.agenda.map((entry) => entry.title).join('；'),
    target: call.target,
    createdAt: nowMs
  }
}

export function buildScheduledCallbackRecord(
  input: {
    itemUid?: string
    itemRef?: string
    botId?: string
    sessionId?: string
    worktreeId?: string
    title: string
    reason: string
    greeting?: string
    fireAt: number
    bypassDnd?: boolean
    bypassDesktopAway?: boolean
    bypassSwitchboardDisabled?: boolean
  },
  createdAt: number
): ButlerVoiceScheduledCallback {
  return {
    id: `cb_${randomUUID().slice(0, 8)}`,
    ...(input.itemUid ? { itemUid: input.itemUid } : {}),
    ...(input.itemRef ? { itemRef: input.itemRef } : {}),
    ...(input.botId ? { botId: input.botId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
    title: input.title,
    reason: input.reason,
    ...(input.greeting ? { greeting: input.greeting } : {}),
    fireAt: input.fireAt,
    createdAt,
    ...(input.bypassDnd !== undefined ? { bypassDnd: input.bypassDnd } : {}),
    ...(input.bypassDesktopAway !== undefined
      ? { bypassDesktopAway: input.bypassDesktopAway }
      : {}),
    ...(input.bypassSwitchboardDisabled !== undefined
      ? { bypassSwitchboardDisabled: input.bypassSwitchboardDisabled }
      : {})
  }
}

export type ScheduleCallbackInput = Parameters<typeof buildScheduledCallbackRecord>[0]

export function buildOutboundAgendaItem(
  input: ButlerVoicePlaceOutboundCallInput,
  title: string,
  reason: string,
  nowMs: number
): ButlerVoiceSwitchboardAgendaItem {
  return {
    id: `out_${randomUUID().slice(0, 8)}`,
    source: 'outbound_call',
    priority: 'P0',
    botId: input.botId,
    itemUid: input.itemUid,
    worktreeId: input.worktreeId,
    sessionId: input.sessionId,
    title,
    summary: reason,
    createdAt: nowMs
  }
}

export function buildCallbackAgendaItem(
  callback: ButlerVoiceScheduledCallback,
  nowMs: number
): ButlerVoiceSwitchboardAgendaItem {
  return {
    id: callback.id,
    source: 'scheduled_callback',
    priority: 'P0',
    botId: callback.botId,
    itemUid: callback.itemUid,
    sessionId: callback.sessionId,
    worktreeId: callback.worktreeId,
    title: callback.title,
    summary: callback.reason || '按你预约的时间再次提醒确认。',
    createdAt: nowMs
  }
}

export async function injectAgendaIntoActiveVoiceSession(deps: {
  active: { callId: string; voiceSessionId: string }
  item: ButlerVoiceSwitchboardAgendaItem
  nowMs: number
  readAuth: typeof resolveButlerVoiceClientAuth
  injectContext: typeof injectVoiceSessionContext
  emitEvent: (event: ButlerVoiceRuntimeEvent) => void
}): Promise<void> {
  const { active, item, nowMs, readAuth, injectContext, emitEvent } = deps
  const text = `【总机新进急报 · ${item.title}】${item.summary || '需要老板拍板，请在聊完当前话题后顺口汇报。'}`
  try {
    const auth = await readAuth()
    await injectContext({
      gatewayUrl: auth.gatewayUrl,
      apiKey: auth.apiKey,
      sessionId: active.voiceSessionId,
      text
    })
  } catch {
    // Non-fatal: still push companion card to UI even if gateway inject fails.
  }
  emitEvent({
    type: 'companion-card',
    callId: active.callId,
    card: buildInjectedAgendaCard(item, nowMs)
  })
}

export function buildAgendaHeadline(agenda: readonly ButlerVoiceSwitchboardAgendaItem[]): string {
  if (agenda.length === 1) {
    return agenda[0].title
  }
  return `${agenda[0].title} 等 ${agenda.length} 项待拍板`
}

export function buildInjectedAgendaCard(
  item: ButlerVoiceSwitchboardAgendaItem,
  nowMs: number
): ButlerVoiceCompanionCard {
  return {
    id: `p0-inject-${item.id}`,
    kind: 'decision',
    title: `总机插播 · ${item.title}`,
    summary: '已静默注入当前通话，不二次振铃',
    details: item.summary || undefined,
    ...(item.itemNumber !== undefined
      ? {
          actions: [
            {
              id: 'mark-done',
              label: '标为完成',
              kind: 'primary',
              toolName: 'act_on_item',
              argumentsJson: JSON.stringify({
                action: 'status',
                itemRef: String(item.itemNumber),
                status: 'done'
              })
            },
            {
              id: 'snooze-30m',
              label: '半小时后再说',
              kind: 'secondary',
              toolName: 'act_on_item',
              argumentsJson: JSON.stringify({
                action: 'snooze',
                itemRef: String(item.itemNumber),
                snoozeMinutes: 30
              })
            }
          ]
        }
      : {}),
    createdAt: nowMs
  }
}
