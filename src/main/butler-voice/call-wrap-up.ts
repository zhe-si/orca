import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  buildCallSummary,
  type ButlerVoiceCallSummaryResult,
  type ButlerVoiceSessionTarget,
  type ButlerVoiceToolExecutionRecord,
  type ButlerVoiceTranscriptTurn
} from '../../packages/butler-voice/src'
import {
  deliverMessageToMainSession,
  type MainSessionDeliveryOutcome
} from './main-session-delivery'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'

export type FinishCallRuntimeInput = {
  callId: string
  startedAt: number
  endedAt: number
  target: ButlerVoiceSessionTarget
  turns: readonly ButlerVoiceTranscriptTurn[]
  toolRecords: readonly ButlerVoiceToolExecutionRecord[]
}

export type FinishCallDeps = {
  archiveRootDir?: string
  deliver?: (
    target: ButlerVoiceSessionTarget,
    markdown: string
  ) => Promise<MainSessionDeliveryOutcome>
}

function formatArchiveFileName(timestamp: number, callId: string): string {
  const date = new Date(timestamp)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('')
  const safeId = callId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'call'
  return `${stamp}-${safeId}.md`
}

export function defaultVoiceLogsDir(): string {
  return join(homedir(), '.orca', 'voice-logs')
}

/**
 * Zero-click automatic call wrap-up:
 * 1. Archives verbatim transcript (PlaybackPositionTracker-trimmed) + structured summary under ~/.orca/voice-logs/.
 * 2. Pure chitchat / read-only queries with no follow-ups -> silent archive only (never disturbs main session).
 * 3. Substantive decisions, executed actions, or follow-ups -> immediately auto-sends structured summary with
 *    anti-duplication section directly into the main session (queuing natively if main agent is working).
 */
export async function finishButlerVoiceCall(
  host: ButlerVoiceRuntimeHost,
  input: FinishCallRuntimeInput,
  deps: FinishCallDeps = {}
): Promise<ButlerVoiceCallSummaryResult> {
  const archiveDir = deps.archiveRootDir ?? defaultVoiceLogsDir()
  const archivePath = join(archiveDir, formatArchiveFileName(input.endedAt, input.callId))
  const targetLabel =
    input.target.label || input.target.sessionId || input.target.worktreeId || 'Orca Session'

  const summary = buildCallSummary({
    callId: input.callId,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    targetLabel,
    turns: input.turns,
    toolRecords: input.toolRecords,
    archivePath
  })

  await mkdir(archiveDir, { recursive: true })
  await writeFile(archivePath, summary.archiveMarkdown, 'utf8')

  if (summary.classification === 'chitchat') {
    return {
      classification: 'chitchat',
      markdown: summary.markdown,
      archivePath,
      deliveredToMainSession: false,
      deliveryMode: 'archived_only',
      decisions: summary.decisions,
      executedActions: summary.executedActions,
      followUps: summary.followUps
    }
  }

  const deliver =
    deps.deliver ?? ((target, markdown) => deliverMessageToMainSession(host, target, markdown))
  const delivery = await deliver(input.target, summary.markdown)

  return {
    classification: 'actionable',
    markdown: summary.markdown,
    archivePath,
    deliveredToMainSession: delivery.delivered,
    deliveryMode: delivery.mode,
    ...(delivery.error ? { error: delivery.error } : {}),
    decisions: summary.decisions,
    executedActions: summary.executedActions,
    followUps: summary.followUps
  }
}
