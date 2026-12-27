import { errorMessage } from '#shared/errors/error-message'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { findInStructuredAgentSession } from '../native-chat/transcript-find/structured-agent-session-find'
import { readNativeChatTranscriptTail } from '../native-chat/transcript-tail-reader'
import { searchSessionService } from '../ai-vault-search/session-search-service-registry'
import {
  isMutatingToolCall,
  serializeToolResult,
  stripTranscriptNoise,
  type ButlerVoiceCompanionCard,
  type ButlerVoiceToolExecuteResult
} from '../../packages/butler-voice/src'
import { deliverMessageToMainSession } from './main-session-delivery'
import { dispatchBackgroundResearch } from './research-dispatcher'
import {
  asInt,
  asString,
  handleActOnItem,
  handleListAndShowItems,
  handleManageWorkers,
  type ToolRouterContext
} from './tool-items-workers'

export type { ToolRouterContext } from './tool-items-workers'

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed))
      : {}
  } catch {
    return {}
  }
}

function summarizeArgs(args: Record<string, unknown>): string {
  const parts = Object.entries(args)
    .slice(0, 4)
    .map(([key, value]) => {
      const rendered = typeof value === 'string' ? value : JSON.stringify(value)
      return `${key}=${String(rendered ?? '').slice(0, 60)}`
    })
  return parts.join(', ') || '无参数'
}

async function handleReadSessionHistory(
  args: Record<string, unknown>,
  ctx: ToolRouterContext
): Promise<{ payload: unknown; summary: string; refs?: string[] }> {
  const query = asString(args.query)
  const limit = asInt(args.limit, 12, 1, 30)
  const { target } = ctx
  if (!target.sessionId) {
    return {
      payload: { error: '当前通话未绑定会话 ID，无法读取更早历史。' },
      summary: '未绑定会话'
    }
  }
  const host = getStructuredAgentSessionHost()
  if (host && target.mode !== 'bridge') {
    if (query) {
      const found = await findInStructuredAgentSession(
        await host.journalReads(target.sessionId),
        target.sessionId,
        { query }
      )
      return {
        payload: { sessionId: target.sessionId, query, matches: found },
        summary: `检索会话历史「${query}」`
      }
    }
    const res = await host.history({
      sessionId: target.sessionId,
      limit,
      direction: 'tail'
    })
    const items = res.page.items.slice(-limit).map((item) => ({
      id: item.itemId,
      role: 'role' in item.body ? item.body.role : item.body.kind,
      text: stripTranscriptNoise(JSON.stringify(item.body), 320)
    }))
    return {
      payload: { sessionId: target.sessionId, count: items.length, items },
      summary: `读取最近 ${items.length} 条会话记录`
    }
  }
  if (target.agent) {
    const tail = await readNativeChatTranscriptTail({
      agent: target.agent,
      sessionId: target.sessionId,
      transcriptPath: target.transcriptPath,
      limit
    })
    return { payload: tail, summary: `读取终端会话尾部 ${limit} 条记录` }
  }
  return { payload: { items: [], note: '暂无可读取的历史记录。' }, summary: '无历史记录' }
}

async function handleSearchPastSessions(
  args: Record<string, unknown>,
  ctx: ToolRouterContext
): Promise<{ payload: unknown; summary: string }> {
  const query = asString(args.query) ?? ''
  const limit = asInt(args.limit, 6, 1, 12)
  if (!query) {
    const listed = await ctx.host.listAiVaultSessions({ limit })
    return { payload: listed, summary: `列出最近 ${limit} 条历史会话` }
  }
  try {
    const result = await searchSessionService({ query, limit }, 'runtime')
    return { payload: result, summary: `跨会话检索「${query}」` }
  } catch {
    const listed = await ctx.host.listAiVaultSessions({ limit })
    return { payload: listed, summary: `索引未就绪，已回退列出最近 ${limit} 条会话` }
  }
}

async function handleReadFileOrArtifact(
  args: Record<string, unknown>,
  ctx: ToolRouterContext
): Promise<{ payload: unknown; summary: string }> {
  const action = asString(args.action) ?? 'read_file'
  if (action === 'list_artifacts') {
    const listed = await ctx.host.listArtifacts()
    return { payload: listed, summary: '列出当前工作区产物' }
  }
  const relativePath = asString(args.relativePath)
  if (!relativePath) {
    return { payload: { error: '读取文件需要提供 relativePath。' }, summary: '缺少文件路径' }
  }
  const worktree = ctx.target.worktreeId ?? (await ctx.host.listWorktrees())[0]?.id
  if (!worktree) {
    return { payload: { error: '当前未定位到工作区，无法读取文件。' }, summary: '未定位工作区' }
  }
  const offset = typeof args.offset === 'number' ? args.offset : undefined
  if (offset !== undefined) {
    const length = asInt(args.length, 4000, 200, 12000)
    const chunk = await ctx.host.readFileChunk(worktree, relativePath, offset, length)
    return { payload: chunk, summary: `读取文件片段 ${relativePath}` }
  }
  const preview = await ctx.host.readFilePreview(worktree, relativePath, 12_000)
  return { payload: preview, summary: `读取文件 ${relativePath}` }
}

async function handleDispatchBackgroundResearch(
  args: Record<string, unknown>,
  ctx: ToolRouterContext
): Promise<{ payload: unknown; summary: string; refs: string[]; card: ButlerVoiceCompanionCard }> {
  const topic = asString(args.topic) ?? '后台专项调研'
  const instructions = asString(args.instructions) ?? topic
  return dispatchBackgroundResearch(topic, instructions, ctx)
}

async function handleSendToMainAgent(
  args: Record<string, unknown>,
  ctx: ToolRouterContext
): Promise<{ payload: unknown; summary: string; refs: string[] }> {
  const instruction = asString(args.instruction)
  if (!instruction) {
    return {
      payload: { error: '发送指令给主会话需要提供 instruction。' },
      summary: '缺少主会话指令',
      refs: []
    }
  }
  const delivery = await deliverMessageToMainSession(
    ctx.host,
    ctx.target,
    `[语音秘书即时下发]\n\n${instruction}`
  )
  return {
    payload: delivery,
    summary: delivery.delivered
      ? `已直接向主会话下发指令（${delivery.mode === 'queued' ? '主会话忙碌已自动排队' : '已立即启动'}）：${instruction.slice(0, 60)}`
      : `下发主会话失败：${delivery.error ?? '未知原因'}`,
    refs: delivery.clientMessageId ? [delivery.clientMessageId] : []
  }
}

const MAX_OUTBOUND_DELAY_SECONDS = 7 * 24 * 3600

async function handlePlaceOrScheduleCall(
  toolName: 'place_call' | 'schedule_callback',
  args: Record<string, unknown>,
  ctx: ToolRouterContext
): Promise<{ payload: unknown; summary: string; refs: string[] }> {
  const title = asString(args.title) ?? '语音秘书回拨提醒'
  const reason = asString(args.reason) ?? title
  const greeting = asString(args.greeting)
  const rawSeconds =
    typeof args.delaySeconds === 'number' && Number.isFinite(args.delaySeconds)
      ? args.delaySeconds
      : undefined
  const rawMinutes =
    typeof args.delayMinutes === 'number' && Number.isFinite(args.delayMinutes)
      ? args.delayMinutes
      : undefined
  const unclampedSeconds =
    rawSeconds !== undefined
      ? Math.max(0, Math.round(rawSeconds))
      : rawMinutes !== undefined
        ? Math.max(1, Math.round(rawMinutes * 60))
        : toolName === 'schedule_callback'
          ? 300
          : 0
  const delaySeconds = Math.min(MAX_OUTBOUND_DELAY_SECONDS, unclampedSeconds)
  if (!ctx.placeOutboundCall) {
    return {
      payload: { ok: false, error: '当前运行环境不支持总机主动外呼。' },
      summary: '当前环境未挂载总机外呼能力',
      refs: []
    }
  }
  const receipt = await ctx.placeOutboundCall({
    title,
    reason,
    greeting,
    delaySeconds,
    bypassDnd: true,
    bypassDesktopAway: true,
    bypassSwitchboardDisabled: true,
    sessionId: ctx.target.sessionId,
    worktreeId: ctx.target.worktreeId,
    botId: ctx.target.botId
  })
  const ref = receipt.callbackId ?? receipt.callId
  const summary =
    receipt.status === 'scheduled'
      ? `已预约 ${delaySeconds} 秒后回拨「${title}」（当前在线保活手机 ${receipt.signalingClientCount} 台）`
      : receipt.ok
        ? `已发起主动来电「${title}」（在线保活手机 ${receipt.signalingClientCount} 台）`
        : `外呼未送达：${receipt.error ?? '无在线设备'}`
  return { payload: receipt, summary, refs: ref ? [ref] : [] }
}

/** Routes a single real-time voice tool call to Orca's live runtime services. */
export async function executeButlerVoiceTool(
  toolCallId: string,
  name: string,
  argumentsJson: string,
  ctx: ToolRouterContext
): Promise<ButlerVoiceToolExecuteResult> {
  const args = parseArgs(argumentsJson)
  const argsSummary = summarizeArgs(args)
  const mutated = isMutatingToolCall(name, args)
  const executedAt = Date.now()

  try {
    let payload: unknown
    let summary = name
    let refs: string[] = []
    let card: ButlerVoiceCompanionCard | undefined
    let shouldEndCall = false

    switch (name) {
      case 'read_session_history': {
        const res = await handleReadSessionHistory(args, ctx)
        payload = res.payload
        summary = res.summary
        refs = res.refs ?? []
        break
      }
      case 'search_past_sessions': {
        const res = await handleSearchPastSessions(args, ctx)
        payload = res.payload
        summary = res.summary
        break
      }
      case 'read_file_or_artifact': {
        const res = await handleReadFileOrArtifact(args, ctx)
        payload = res.payload
        summary = res.summary
        break
      }
      case 'list_and_show_items': {
        const res = await handleListAndShowItems(args, ctx)
        payload = res.payload
        summary = res.summary
        card = res.card
        break
      }
      case 'act_on_item': {
        const res = await handleActOnItem(args, ctx)
        payload = res.payload
        summary = res.summary
        refs = res.refs
        break
      }
      case 'manage_workers': {
        const res = await handleManageWorkers(args, ctx)
        payload = res.payload
        summary = res.summary
        refs = res.refs
        card = res.card
        break
      }
      case 'dispatch_background_research': {
        const res = await handleDispatchBackgroundResearch(args, ctx)
        payload = res.payload
        summary = res.summary
        refs = res.refs
        card = res.card
        break
      }
      case 'send_to_main_agent': {
        const res = await handleSendToMainAgent(args, ctx)
        payload = res.payload
        summary = res.summary
        refs = res.refs
        break
      }
      case 'subscribe_task_call': {
        const label = asString(args.label) ?? '当前任务完成汇报'
        const sessionId = asString(args.sessionId) ?? ctx.target.sessionId
        const worktreeId = asString(args.worktreeId) ?? ctx.target.worktreeId
        const sub = await ctx.subscribeTaskCall?.({ label, sessionId, worktreeId })
        payload = { ok: true, subscription: sub ?? { label, sessionId, worktreeId } }
        summary = `已登记任务「${label}」完成后总机主动致电`
        break
      }
      case 'schedule_callback':
      case 'place_call': {
        const res = await handlePlaceOrScheduleCall(name, args, ctx)
        payload = res.payload
        summary = res.summary
        refs = res.refs
        break
      }
      case 'end_voice_call': {
        shouldEndCall = true
        payload = {
          ok: true,
          action: 'end_call',
          reason: asString(args.reason) ?? 'completed'
        }
        summary = '老板自然道别，结束通话'
        break
      }
      default:
        return {
          ok: false,
          output: JSON.stringify({ error: `Unknown voice secretary tool: ${name}` }),
          record: {
            callId: toolCallId,
            toolName: name,
            argsSummary,
            resultSummary: `未知工具 ${name}`,
            mutated: false,
            referenceIds: [],
            executedAt
          }
        }
    }

    if (card) {
      ctx.emitEvent({ type: 'companion-card', callId: ctx.callId, card })
    }

    return {
      ok: true,
      output: serializeToolResult(payload),
      record: {
        callId: toolCallId,
        toolName: name,
        argsSummary,
        resultSummary: summary,
        mutated,
        referenceIds: refs,
        executedAt
      },
      ...(card ? { companionCard: card } : {}),
      ...(shouldEndCall ? { shouldEndCall: true } : {})
    }
  } catch (error) {
    const message = errorMessage(error)
    return {
      ok: false,
      output: serializeToolResult({ error: message }),
      record: {
        callId: toolCallId,
        toolName: name,
        argsSummary,
        resultSummary: `执行失败：${message.slice(0, 120)}`,
        mutated: false,
        referenceIds: [],
        executedAt
      }
    }
  }
}
