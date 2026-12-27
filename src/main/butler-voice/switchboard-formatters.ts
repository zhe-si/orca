import type {
  ButlerVoiceCompanionCard,
  ButlerVoiceSwitchboardAgendaItem,
  ButlerVoiceSwitchboardConfig
} from '../../packages/butler-voice/src'

export const SWITCHBOARD_CALLER_NAME = 'Orca 秘书总机'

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
