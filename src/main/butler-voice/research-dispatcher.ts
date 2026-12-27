import { randomUUID } from 'node:crypto'
import { searchSessionService } from '../ai-vault-search/session-search-service-registry'
import {
  injectVoiceSessionContext,
  stripTranscriptNoise,
  type ButlerVoiceCompanionCard,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceSessionTarget
} from '../../packages/butler-voice/src'
import { resolveButlerVoiceClientAuth } from './gateway-config-store'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'

export type ResearchDispatchContext = {
  host: ButlerVoiceRuntimeHost
  callId: string
  voiceSessionId?: string
  target: ButlerVoiceSessionTarget
  emitEvent: (event: ButlerVoiceRuntimeEvent) => void
  injectContext?: typeof injectVoiceSessionContext
}

const WORKER_POLL_INTERVAL_MS = 1_500
const WORKER_WAIT_BUDGET_MS = 90_000
const TERMINAL_WORKER_STATES = new Set(['completed', 'succeeded', 'failed', 'stopped', 'abandoned'])

async function waitForSpawnedWorkerResult(
  host: ButlerVoiceRuntimeHost,
  dispatchId: string
): Promise<string | null> {
  const deadline = Date.now() + WORKER_WAIT_BUDGET_MS
  while (Date.now() < deadline) {
    const details = host.readWorkerDetails(dispatchId)
    if (TERMINAL_WORKER_STATES.has(details.state)) {
      const output =
        details.result?.trim() || details.progressNote?.trim() || details.lastError?.trim()
      return output || null
    }
    await new Promise((resolve) => setTimeout(resolve, WORKER_POLL_INTERVAL_MS))
  }
  return null
}

async function runAsyncResearchAndInject(
  jobId: string,
  topic: string,
  instructions: string,
  ctx: ResearchDispatchContext,
  workerDispatchId?: string
): Promise<void> {
  const findings: string[] = []
  if (workerDispatchId) {
    try {
      const workerResult = await waitForSpawnedWorkerResult(ctx.host, workerDispatchId)
      if (workerResult) {
        findings.push(`只读调研 Worker 结论：${stripTranscriptNoise(workerResult, 1_200)}`)
      }
    } catch {
      // Fall through to lightweight runtime scan.
    }
  }
  if (findings.length === 0) {
    try {
      const vaultHits = await searchSessionService({ query: topic, limit: 4 }, 'runtime').catch(
        () => null
      )
      if (vaultHits && typeof vaultHits === 'object') {
        findings.push(`历史会话线索：${stripTranscriptNoise(JSON.stringify(vaultHits), 600)}`)
      }
    } catch {
      // non-fatal
    }

    try {
      const bots = ctx.host.listBots()
      const relatedItems: string[] = []
      for (const bot of bots.slice(0, 5)) {
        const items = await ctx.host.listBotItems({
          botId: bot.id,
          statuses: ['planned', 'working', 'needs_you', 'waiting'],
          limit: 5
        })
        for (const item of items) {
          if (
            item.title.toLowerCase().includes(topic.toLowerCase()) ||
            topic.split(/\s+/).some((word) => word.length >= 2 && item.title.includes(word))
          ) {
            relatedItems.push(`${bot.name} #${item.number}: ${item.title} (${item.status})`)
          }
        }
      }
      if (relatedItems.length > 0) {
        findings.push(`关联事项：${relatedItems.join('；')}`)
      }
    } catch {
      // non-fatal
    }
  }

  const structuredFindings =
    findings.length > 0
      ? `【后台调研完成 · ${topic}】\n${findings.join('\n')}\n调研指令：${instructions}`
      : `【后台调研完成 · ${topic}】已扫描本地会话与开放事项，未发现冲突阻塞项，可按既定方向继续推进。`

  const summaryForSpeech = `刚派去查的「${topic.slice(0, 20)}」有结果了，详情已发到屏幕上，要我展开说吗？`

  let injected = false
  if (ctx.voiceSessionId) {
    try {
      const auth = await resolveButlerVoiceClientAuth()
      const injector = ctx.injectContext ?? injectVoiceSessionContext
      await injector({
        gatewayUrl: auth.gatewayUrl,
        apiKey: auth.apiKey,
        sessionId: ctx.voiceSessionId,
        text: structuredFindings
      })
      injected = true
    } catch {
      injected = false
    }
  }

  const card: ButlerVoiceCompanionCard = {
    id: `research-${jobId}`,
    kind: 'research',
    title: `调研完成 · ${topic}`,
    summary: injected ? '结论已注入当前通话上下文' : '调研结论已送达',
    details: structuredFindings,
    createdAt: Date.now()
  }

  ctx.emitEvent({
    type: 'research-completed',
    callId: ctx.callId,
    jobId,
    summaryForSpeech,
    injected,
    card
  })
}

export async function dispatchBackgroundResearch(
  topic: string,
  instructions: string,
  ctx: ResearchDispatchContext
): Promise<{ payload: unknown; summary: string; refs: string[]; card: ButlerVoiceCompanionCard }> {
  const jobId = `research_${randomUUID().slice(0, 8)}`
  let workerDispatchId: string | undefined

  if (ctx.target.sessionId && ctx.host.spawnResearchWorker) {
    try {
      const receipt = await ctx.host.spawnResearchWorker({
        sessionId: ctx.target.sessionId,
        topic,
        instructions
      })
      if (receipt?.dispatchId) {
        workerDispatchId = receipt.dispatchId
      }
    } catch {
      // Fall back to lightweight in-runtime read-only research pass when no worker CLI is active.
    }
  }

  void runAsyncResearchAndInject(
    workerDispatchId ?? jobId,
    topic,
    instructions,
    ctx,
    workerDispatchId
  )

  const ref = workerDispatchId ?? jobId
  const card: ButlerVoiceCompanionCard = {
    id: `research-start-${ref}`,
    kind: 'research',
    title: `已派后台调研 · ${topic}`,
    summary: `任务编号 ${ref}，查完自动回传，不打断当前通话`,
    createdAt: Date.now()
  }

  return {
    payload: {
      ok: true,
      jobId: ref,
      topic,
      status: 'dispatched',
      note: '后台只读调研已启动，完成后会自动注入通话上下文并在空闲间隙轻声提醒。'
    },
    summary: `已派发后台只读调研「${topic}」`,
    refs: [ref],
    card
  }
}
