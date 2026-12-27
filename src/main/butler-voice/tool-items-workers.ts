import type {
  ButlerVoiceCompanionCard,
  ButlerVoicePlaceOutboundCallInput,
  ButlerVoicePlaceOutboundCallResult,
  ButlerVoiceRuntimeEvent,
  ButlerVoiceSessionTarget,
  injectVoiceSessionContext
} from '../../packages/butler-voice/src'
import type { ButlerVoiceBotItemStatus, ButlerVoiceRuntimeHost } from './runtime-host-contract'

export type ToolRouterContext = {
  host: ButlerVoiceRuntimeHost
  callId: string
  voiceSessionId?: string
  target: ButlerVoiceSessionTarget
  emitEvent: (event: ButlerVoiceRuntimeEvent) => void
  injectContext?: typeof injectVoiceSessionContext
  scheduleCallback?: (input: {
    itemUid?: string
    itemRef?: string
    botId?: string
    title: string
    reason: string
    fireAt: number
  }) => Promise<unknown>
  subscribeTaskCall?: (input: {
    label: string
    sessionId?: string
    worktreeId?: string
  }) => Promise<unknown>
  placeOutboundCall?: (
    input: ButlerVoicePlaceOutboundCallInput
  ) => Promise<ButlerVoicePlaceOutboundCallResult>
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function asInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) {
    return fallback
  }
  return Math.min(max, Math.max(min, Math.round(num)))
}

function normalizeItemStatus(raw: string | undefined): ButlerVoiceBotItemStatus | undefined {
  if (!raw) {
    return undefined
  }
  switch (raw) {
    case 'open':
    case 'planned':
      return 'planned'
    case 'in_progress':
    case 'working':
      return 'working'
    case 'needs_you':
    case 'waiting':
    case 'done':
    case 'canceled':
      return raw
    default:
      return undefined
  }
}

function findBot(host: ButlerVoiceRuntimeHost, botRef?: string) {
  const bots = host.listBots()
  if (!botRef) {
    return bots[0]
  }
  const needle = botRef.toLowerCase()
  return (
    bots.find((bot) => bot.id === botRef) ??
    bots.find((bot) => bot.name.toLowerCase() === needle) ??
    bots.find((bot) => bot.name.toLowerCase().includes(needle))
  )
}

export async function handleListAndShowItems(
  args: Record<string, unknown>,
  ctx: ToolRouterContext
): Promise<{ payload: unknown; summary: string; card?: ButlerVoiceCompanionCard }> {
  const itemRef = asString(args.itemRef)
  const botRef = asString(args.botId)
  if (itemRef) {
    const record = await ctx.host.getBotItem(itemRef)
    if (!record) {
      return { payload: { error: `找不到事项 ${itemRef}` }, summary: `未找到事项 ${itemRef}` }
    }
    const events = await ctx.host.getBotItemEvents(record.uid, 12)
    const card: ButlerVoiceCompanionCard = {
      id: `item-${record.uid}-${Date.now()}`,
      kind: 'decision',
      title: `事项 #${record.number} · ${record.title}`,
      summary: `状态：${record.status}`,
      details: record.description ?? undefined,
      actions: [
        {
          id: `done-${record.number}`,
          label: '标为完成',
          kind: 'primary',
          toolName: 'act_on_item',
          argumentsJson: JSON.stringify({
            action: 'status',
            itemRef: String(record.number),
            status: 'done'
          })
        },
        {
          id: `snooze-${record.number}`,
          label: '半小时后再打',
          kind: 'secondary',
          toolName: 'act_on_item',
          argumentsJson: JSON.stringify({
            action: 'snooze',
            itemRef: String(record.number),
            snoozeMinutes: 30
          })
        }
      ],
      createdAt: Date.now()
    }
    return {
      payload: { item: record, events },
      summary: `查看事项 #${record.number}（${record.title}）`,
      card
    }
  }
  const onlyNeedsYou = args.onlyNeedsYou !== false
  const bots = botRef ? [findBot(ctx.host, botRef)].filter(Boolean) : ctx.host.listBots()
  const collected: {
    uid: string
    number: number
    botId: string
    botName: string
    title: string
    status: string
  }[] = []
  for (const bot of bots) {
    if (!bot) {
      continue
    }
    const items = await ctx.host.listBotItems({
      botId: bot.id,
      statuses: onlyNeedsYou ? ['needs_you'] : ['planned', 'working', 'needs_you', 'waiting'],
      limit: 10
    })
    for (const item of items) {
      collected.push({
        uid: item.uid,
        number: item.number,
        botId: bot.id,
        botName: bot.name,
        title: item.title,
        status: item.status
      })
    }
  }
  const card: ButlerVoiceCompanionCard | undefined =
    collected.length > 0
      ? {
          id: `items-list-${Date.now()}`,
          kind: 'items',
          title: onlyNeedsYou ? '待老板拍板事项' : '开放事项清单',
          summary: `共 ${collected.length} 项`,
          items: collected.slice(0, 8).map((entry) => ({
            id: `#${entry.number}`,
            title: `${entry.botName}: ${entry.title}`,
            status: entry.status
          })),
          createdAt: Date.now()
        }
      : undefined
  return {
    payload: { count: collected.length, items: collected },
    summary: `查询事项共 ${collected.length} 条`,
    card
  }
}

export async function handleActOnItem(
  args: Record<string, unknown>,
  ctx: ToolRouterContext
): Promise<{ payload: unknown; summary: string; refs: string[] }> {
  const action = asString(args.action) ?? 'comment'

  if (action === 'add') {
    const bot = findBot(ctx.host, asString(args.botId) ?? ctx.target.botId)
    const title = asString(args.title)
    if (!bot || !title) {
      return {
        payload: { error: '新建事项需要指定所属 Bot 和标题。' },
        summary: '新建事项参数不足',
        refs: []
      }
    }
    const created = await ctx.host.addBotItem({
      botId: bot.id,
      title,
      description: asString(args.text)
    })
    const ref = created.number !== undefined ? `#${created.number}` : created.uid
    return {
      payload: { ok: true, uid: created.uid, number: created.number, title },
      summary: `已为 ${bot.name} 新建事项 ${ref}：${title}`,
      refs: [ref]
    }
  }

  const itemRef = asString(args.itemRef)
  if (!itemRef) {
    return {
      payload: { error: '操作事项需要提供 itemRef。' },
      summary: '缺少事项编号',
      refs: []
    }
  }
  const item = await ctx.host.getBotItem(itemRef)
  if (!item) {
    return {
      payload: { error: `找不到事项 ${itemRef}` },
      summary: `找不到事项 ${itemRef}`,
      refs: []
    }
  }
  const ref = `#${item.number}`

  if (action === 'comment') {
    const text = asString(args.text)
    if (!text) {
      return {
        payload: { error: '回复事项需要提供 text。' },
        summary: '缺少回复内容',
        refs: []
      }
    }
    const outcome = await ctx.host.commentBotItem(item.uid, text)
    return {
      payload: { ok: true, item: ref, eventId: outcome.eventId },
      summary: `已回复事项 ${ref}（${item.title}）：${text.slice(0, 60)}`,
      refs: [ref]
    }
  }

  if (action === 'snooze') {
    const minutes = asInt(args.snoozeMinutes, 30, 1, 7 * 24 * 60)
    const until = Date.now() + minutes * 60_000
    await ctx.host.snoozeBotItem(item.uid, item.lastEventId, until)
    await ctx.scheduleCallback?.({
      itemUid: item.uid,
      itemRef: ref,
      botId: asString(args.botId) ?? ctx.target.botId,
      title: item.title,
      reason: `按约定延后 ${minutes} 分钟回拨确认`,
      fireAt: until
    })
    return {
      payload: { ok: true, item: ref, snoozedMinutes: minutes, until, callbackScheduled: true },
      summary: `已将事项 ${ref}（${item.title}）延后 ${minutes} 分钟并登记准点回拨`,
      refs: [ref]
    }
  }

  const status = normalizeItemStatus(asString(args.status))
  if (!status) {
    return {
      payload: { error: '修改状态需要提供有效 status。' },
      summary: '缺少目标状态',
      refs: []
    }
  }
  await ctx.host.setBotItemStatus(item.uid, status, asString(args.text))
  return {
    payload: { ok: true, item: ref, status },
    summary: `已将事项 ${ref}（${item.title}）状态更新为 ${status}`,
    refs: [ref]
  }
}

export async function handleManageWorkers(
  args: Record<string, unknown>,
  ctx: ToolRouterContext
): Promise<{
  payload: unknown
  summary: string
  refs: string[]
  card?: ButlerVoiceCompanionCard
}> {
  const action = asString(args.action) ?? 'list'

  if (action === 'list') {
    const workers = ctx.target.sessionId
      ? await ctx.host.listSessionWorkers(ctx.target.sessionId)
      : []
    const card: ButlerVoiceCompanionCard | undefined =
      workers.length > 0
        ? {
            id: `workers-${Date.now()}`,
            kind: 'workers',
            title: '当前后台 Workers',
            summary: `共 ${workers.length} 个任务`,
            items: workers.slice(0, 8).map((worker) => ({
              id: worker.dispatchId,
              title: worker.title || worker.dispatchId,
              status: worker.state,
              detail: worker.pendingQuestion ? '有待回复提问' : undefined
            })),
            createdAt: Date.now()
          }
        : undefined
    return {
      payload: { count: workers.length, workers: workers.slice(0, 12) },
      summary: `查询到 ${workers.length} 个后台 Worker`,
      refs: [],
      card
    }
  }

  if (action === 'read') {
    const dispatchId = asString(args.dispatchId)
    if (!dispatchId) {
      return {
        payload: { error: '读取 Worker 输出需要 dispatchId。' },
        summary: '缺少 dispatchId',
        refs: []
      }
    }
    const details = ctx.host.readWorkerDetails(dispatchId)
    return {
      payload: details,
      summary: `读取 Worker ${dispatchId} 状态与输出`,
      refs: [dispatchId]
    }
  }

  if (action === 'reply') {
    const messageId = asString(args.messageId)
    const body = asString(args.body)
    if (!messageId || !body) {
      return {
        payload: { error: '回复 Worker 需要 messageId 和 body。' },
        summary: '回复参数不足',
        refs: []
      }
    }
    const res = await ctx.host.replyWorkerQuestion(messageId, body)
    if (!res.ok) {
      return { payload: { error: res.error }, summary: res.error, refs: [] }
    }
    return {
      payload: { ok: true, messageId, answerId: res.answerId },
      summary: `已回复 Worker 提问 ${messageId}`,
      refs: [messageId, res.dispatchId]
    }
  }

  const dispatchId = asString(args.dispatchId)
  const promptId = asString(args.promptId)
  const rawDecision = asString(args.decision)
  const decision =
    rawDecision === 'allow' || rawDecision === 'allowForSession' || rawDecision === 'deny'
      ? rawDecision
      : undefined
  if (!dispatchId || !promptId || !decision) {
    return {
      payload: { error: '审批 Worker 需要 dispatchId、promptId 和 decision。' },
      summary: '审批参数不足',
      refs: []
    }
  }
  const receipt = await ctx.host.approveWorkerPrompt({
    dispatchId,
    promptId,
    decision,
    reason: asString(args.body)
  })
  return {
    payload: receipt,
    summary: `已直接审批 Worker ${dispatchId}（决定：${decision}）`,
    refs: [dispatchId, promptId]
  }
}
