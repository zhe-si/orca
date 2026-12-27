import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { readNativeChatTranscriptTail } from '../native-chat/transcript-tail-reader'
import {
  assembleSessionBrief,
  type BriefSourceTurn,
  type ButlerVoiceSessionBrief,
  type ButlerVoiceSessionTarget
} from '../../packages/butler-voice/src'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'

const MAX_BRIEF_FILE_BYTES = 1_600

async function readBoundedText(filePath: string): Promise<string | undefined> {
  try {
    const content = await readFile(filePath, 'utf8')
    const trimmed = content.trim()
    if (!trimmed) {
      return undefined
    }
    return trimmed.length > MAX_BRIEF_FILE_BYTES
      ? `${trimmed.slice(0, MAX_BRIEF_FILE_BYTES)}…`
      : trimmed
  } catch {
    return undefined
  }
}

function extractTextFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) {
    return ''
  }
  const parts: string[] = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') {
      continue
    }
    if (
      'type' in block &&
      block.type === 'text' &&
      'text' in block &&
      typeof block.text === 'string'
    ) {
      parts.push(block.text)
    } else if ('markdown' in block && typeof block.markdown === 'string') {
      parts.push(block.markdown)
    }
  }
  return parts.join('\n').trim()
}

function extractStructuredTurns(history: unknown): BriefSourceTurn[] {
  if (!history || typeof history !== 'object' || !('items' in history)) {
    return []
  }
  const items = history.items
  if (!Array.isArray(items)) {
    return []
  }
  const turns: BriefSourceTurn[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('body' in item)) {
      continue
    }
    const body = item.body
    if (!body || typeof body !== 'object') {
      continue
    }
    const kind = 'kind' in body && typeof body.kind === 'string' ? body.kind : undefined
    const role = 'role' in body && typeof body.role === 'string' ? body.role : undefined
    if (kind !== 'message' || (role !== 'user' && role !== 'assistant')) {
      continue
    }
    const directText =
      'text' in body && typeof body.text === 'string' && body.text.trim() ? body.text : undefined
    const blocks = 'blocks' in body ? body.blocks : undefined
    const text = directText ?? extractTextFromBlocks(blocks)
    if (text) {
      turns.push({ role, text })
    }
  }
  return turns.slice(-20)
}

async function readRecentTurns(target: ButlerVoiceSessionTarget): Promise<BriefSourceTurn[]> {
  if (target.sessionId && target.mode !== 'bridge') {
    const host = getStructuredAgentSessionHost()
    if (host && host.hasSession(target.sessionId)) {
      try {
        const res = await host.history({
          sessionId: target.sessionId,
          limit: 24,
          direction: 'tail'
        })
        const turns = extractStructuredTurns(res.page)
        if (turns.length > 0) {
          return turns
        }
      } catch {
        // Fall through to transcript tail reader when structured session is at rest.
      }
    }
  }
  if (target.agent && target.sessionId) {
    try {
      const tail = await readNativeChatTranscriptTail({
        agent: target.agent,
        sessionId: target.sessionId,
        transcriptPath: target.transcriptPath,
        limit: 16
      })
      if ('messages' in tail && Array.isArray(tail.messages)) {
        const turns: BriefSourceTurn[] = []
        for (const msg of tail.messages) {
          if (msg.role === 'user' || msg.role === 'assistant') {
            const text = extractTextFromBlocks(msg.blocks)
            if (text) {
              turns.push({ role: msg.role, text })
            }
          }
        }
        return turns.slice(-20)
      }
    } catch {
      // Missing transcript is normal for brand-new sessions.
    }
  }
  return []
}

async function readNeedsYouSummaries(
  host: ButlerVoiceRuntimeHost,
  preferredBotId?: string
): Promise<string[]> {
  try {
    const bots = host.listBots()
    const targetBots = preferredBotId
      ? bots.filter((bot) => bot.id === preferredBotId)
      : bots.slice(0, 6)
    const pages = await Promise.all(
      targetBots.map(async (bot) => {
        try {
          const items = await host.listBotItems({
            botId: bot.id,
            statuses: ['needs_you'],
            limit: 4
          })
          return items.map((item) => `[${bot.name} #${item.number}] ${item.title}`)
        } catch {
          return []
        }
      })
    )
    return pages.flat().slice(0, 8)
  } catch {
    return []
  }
}

async function readActiveWorkerSummaries(
  host: ButlerVoiceRuntimeHost,
  sessionId?: string
): Promise<string[]> {
  if (!sessionId) {
    return []
  }
  try {
    const workers = await host.listSessionWorkers(sessionId)
    return workers
      .filter((worker) => worker.state === 'working')
      .slice(0, 6)
      .map(
        (worker) =>
          `${worker.title || worker.dispatchId}（状态：${worker.state}${worker.pendingQuestion ? '，有待回复提问' : ''}）`
      )
  } catch {
    return []
  }
}

/** Builds the lightweight (<4K tokens) layered opening context within ~150ms. */
export async function buildButlerVoiceSessionBrief(
  host: ButlerVoiceRuntimeHost,
  target: ButlerVoiceSessionTarget
): Promise<ButlerVoiceSessionBrief> {
  const startedAt = performance.now()
  const bots = (() => {
    try {
      return host.listBots()
    } catch {
      return []
    }
  })()

  const resolvedBotId =
    target.botId ?? (target.worktreeId ? host.botOfWorkspace(target.worktreeId) : null) ?? undefined
  const activeBot = resolvedBotId ? bots.find((bot) => bot.id === resolvedBotId) : undefined

  const workspaceSummaryPromise = (async (): Promise<string | undefined> => {
    if (!target.worktreeId) {
      return undefined
    }
    try {
      const worktrees = await host.listWorktrees()
      const worktree = worktrees.find((item) => item.id === target.worktreeId)
      if (worktree) {
        return `工作区 ${worktree.displayName ?? worktree.branch ?? worktree.id}（分支 ${worktree.branch ?? 'unknown'}）`
      }
    } catch {
      // ignore catalog lookup failure
    }
    return undefined
  })()

  const botFolder = activeBot?.homeFolder ?? null

  const [
    workspaceSummary,
    botSoulExcerpt,
    botMemoryExcerpt,
    recentTurns,
    needsYouSummaries,
    activeWorkerSummaries
  ] = await Promise.all([
    workspaceSummaryPromise,
    botFolder ? readBoundedText(join(botFolder, 'SOUL.md')) : Promise.resolve(undefined),
    botFolder ? readBoundedText(join(botFolder, 'MEMORY.md')) : Promise.resolve(undefined),
    readRecentTurns(target),
    readNeedsYouSummaries(host, activeBot?.id),
    readActiveWorkerSummaries(host, target.sessionId)
  ])

  const targetLabel =
    target.label ||
    (activeBot ? `Bot「${activeBot.name}」会话` : workspaceSummary || '当前 Orca 对话会话')

  const assembled = assembleSessionBrief({
    targetLabel,
    workspaceSummary,
    botSoulExcerpt,
    botMemoryExcerpt,
    recentTurns,
    needsYouSummaries,
    activeWorkerSummaries
  })

  return {
    systemPrompt: assembled.systemPrompt,
    openingContext: assembled.openingContext,
    greeting: assembled.greeting,
    targetSummary: assembled.targetSummary,
    needsYouCount: needsYouSummaries.length,
    activeWorkerCount: activeWorkerSummaries.length,
    estimatedTokens: assembled.estimatedTokens,
    builtInMs: Math.max(1, Math.round(performance.now() - startedAt))
  }
}
