import type {
  ButlerVoiceCallClassification,
  ButlerVoiceToolExecutionRecord,
  ButlerVoiceTranscriptTurn
} from './secretary-types'

const PURE_READONLY_QUERY_PATTERNS = [
  /^(?:帮我|请|麻烦(?:你)?)?(?:看一下|看下|查一下|查下|查看|看看|问一下|问下|说说|汇报下).*(?:状态|进度|情况|列表|待办|事项|结果|日志|报错|有没有|怎么样|如何)[？?。!！\s]*$/,
  /^(?:现在|目前|当前)?(?:什么情况|进展如何|进度怎么样|有(?:什么|哪些)(?:待办|消息|通知|事项))[？?。!！\s]*$/,
  /^(?:check|show|list|what(?:'s| is))\s+(?:the\s+)?(?:status|progress|state|items|workers)\b[^.?!]*[?.\s]*$/i
]

const ACTIONABLE_USER_PATTERNS = [
  /决定|拍板|定下来|就按|采用|选用|方案\s*[A-Za-z0-9一二三]/,
  /(?:去改|修改|更新|实现|写一下|重构|修复|部署|提交|发给|通知|提醒|创建|建个|加到|安排|排查|调研|跟进|下一步|接下来|继续做|帮我(?:改|写|修|删|加|建|提|跑|发|推|回|合|部署|处理|执行))/,
  /\b(implement|fix|update|create|deploy|refactor|follow\s*up|decide|proceed|ship|run)\b/i
]

const DECISION_PATTERNS = [
  /决定|拍板|定下来|就选|采用|先做|暂缓|取消|同意|确认|按这个来/,
  /\b(decided|confirmed|approved|go\s+with|skip|defer)\b/i
]

const FOLLOW_UP_PATTERNS = [
  /主\s*agent|主会话|(?:去改|修改|更新|实现|写一下|修复|排查|跟进|接下来|下一步|整理|补上|加上|删掉|帮我(?:改|写|修|删|加|建|提|跑|发|推|回|合|部署|处理|执行))/,
  /\b(follow\s*up|update|implement|fix|add|remove|deploy|refactor)\b/i
]

function isPureReadOnlyQuery(text: string): boolean {
  const clean = text.trim()
  if (!clean) {
    return true
  }
  if (DECISION_PATTERNS.some((pattern) => pattern.test(clean))) {
    return false
  }
  return PURE_READONLY_QUERY_PATTERNS.some((pattern) => pattern.test(clean))
}

export type CallSummaryBuildInput = {
  callId: string
  startedAt: number
  endedAt: number
  targetLabel: string
  turns: readonly ButlerVoiceTranscriptTurn[]
  toolRecords: readonly ButlerVoiceToolExecutionRecord[]
  archivePath: string
}

export type BuiltCallSummary = {
  classification: ButlerVoiceCallClassification
  markdown: string
  archiveMarkdown: string
  decisions: string[]
  executedActions: string[]
  followUps: string[]
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function formatDuration(startedAt: number, endedAt: number): string {
  const seconds = Math.max(1, Math.round((endedAt - startedAt) / 1000))
  if (seconds < 60) {
    return `${seconds}秒`
  }
  const minutes = Math.round(seconds / 60)
  return `${minutes}分钟`
}

/** Return only what the user actually heard for assistant turns (respecting PlaybackPositionTracker). */
export function effectiveTurnText(turn: ButlerVoiceTranscriptTurn): string {
  if (turn.role === 'assistant') {
    const heard = turn.playedText !== undefined ? turn.playedText : turn.text
    return heard.trim()
  }
  return turn.text.trim()
}

function dedupeLimited(items: readonly string[], limit: number): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    const clean = raw.replace(/\s+/g, ' ').trim()
    if (!clean || seen.has(clean)) {
      continue
    }
    seen.add(clean)
    out.push(clean)
    if (out.length >= limit) {
      break
    }
  }
  return out
}

function formatExecutedAction(record: ButlerVoiceToolExecutionRecord): string {
  const refs =
    record.referenceIds.length > 0 ? `（关联标识：${record.referenceIds.join(', ')}）` : ''
  return `${record.resultSummary}${refs}`
}

export function buildCallSummary(input: CallSummaryBuildInput): BuiltCallSummary {
  const heardTurns = input.turns
    .map((turn) => ({ ...turn, heard: effectiveTurnText(turn) }))
    .filter((turn) => turn.heard.length > 0)

  const userTurns = heardTurns.filter((turn) => turn.role === 'user')
  const mutatedTools = input.toolRecords.filter((record) => record.mutated)
  const dispatchedMainAgentSnippets = mutatedTools
    .filter((record) => record.toolName === 'send_to_main_agent')
    .map((record) => `${record.argsSummary} ${record.resultSummary}`.toLowerCase())

  const alreadySentToMainAgent = (utterance: string): boolean => {
    if (dispatchedMainAgentSnippets.length === 0) {
      return false
    }
    const clean = utterance.replace(/[\s，。！？,.!?]/g, '').toLowerCase()
    if (clean.length < 4) {
      return false
    }
    return dispatchedMainAgentSnippets.some((snippet) => {
      const compact = snippet.replace(/[\s，。！？,.!?]/g, '')
      return (
        compact.includes(clean.slice(0, Math.min(12, clean.length))) ||
        clean.includes(compact.slice(0, Math.min(12, compact.length)))
      )
    })
  }

  const decisions = dedupeLimited(
    userTurns
      .filter((turn) => DECISION_PATTERNS.some((pattern) => pattern.test(turn.heard)))
      .map((turn) => turn.heard),
    6
  )

  const executedActions = dedupeLimited(mutatedTools.map(formatExecutedAction), 10)

  const followUps = dedupeLimited(
    userTurns
      .filter(
        (turn) =>
          !isPureReadOnlyQuery(turn.heard) &&
          !alreadySentToMainAgent(turn.heard) &&
          FOLLOW_UP_PATTERNS.some((pattern) => pattern.test(turn.heard))
      )
      .map((turn) => turn.heard),
    6
  )

  const hasActionableUserIntent = userTurns.some(
    (turn) =>
      !isPureReadOnlyQuery(turn.heard) &&
      ACTIONABLE_USER_PATTERNS.some((pattern) => pattern.test(turn.heard))
  )
  const classification: ButlerVoiceCallClassification =
    mutatedTools.length > 0 ||
    decisions.length > 0 ||
    followUps.length > 0 ||
    hasActionableUserIntent
      ? 'actionable'
      : 'chitchat'

  const header = `[语音秘书通话纪要 · ${formatClock(input.startedAt)}–${formatClock(input.endedAt)} · ${formatDuration(input.startedAt, input.endedAt)}]`

  const decisionLines =
    decisions.length > 0
      ? decisions.map((line) => `- ${line}`).join('\n')
      : classification === 'actionable' && userTurns.length > 0
        ? `- ${userTurns.at(-1)!.heard}`
        : '- 本次通话无新增决策。'

  const executedLines =
    executedActions.length > 0
      ? executedActions.map((line) => `- ${line}`).join('\n')
      : '- 无（语音秘书未在通话中执行外部写操作）。'

  const followUpLines =
    followUps.length > 0
      ? followUps.map((line) => `- ${line}`).join('\n')
      : executedActions.length > 0
        ? '- 上述动作已由语音秘书直接执行，请结合结果推进剩余事项，切勿重复执行第 2 节中的动作。'
        : '- 请基于第 1 节已确认的结论直接启动后续执行。'

  const markdown = [
    header,
    '',
    '### 1. 本次讨论结论与决策',
    decisionLines,
    '',
    '### 2. 已由语音秘书直接执行（请勿重复执行）',
    executedLines,
    '',
    '### 3. 待主 Agent 跟进动作',
    followUpLines,
    '',
    `> 完整口语逐字稿已本地归档（不占用主上下文）：\`${input.archivePath}\``
  ].join('\n')

  const transcriptLines = heardTurns.map((turn) => {
    const speaker = turn.role === 'user' ? '老板' : '语音秘书'
    const tag = turn.role === 'assistant' && turn.interrupted ? '（被打断，仅记录已播部分）' : ''
    return `- [${formatClock(turn.timestamp)}] **${speaker}**${tag}：${turn.heard}`
  })

  const toolLedgerLines = input.toolRecords.map(
    (record) =>
      `- [${formatClock(record.executedAt)}] \`${record.toolName}\` (${record.mutated ? '写操作' : '只读'})：${record.argsSummary} → ${record.resultSummary}`
  )

  const archiveMarkdown = [
    `# 语音秘书通话归档 · ${input.callId}`,
    '',
    `- 目标会话：${input.targetLabel}`,
    `- 时间：${new Date(input.startedAt).toISOString()} → ${new Date(input.endedAt).toISOString()}`,
    `- 分类：${classification === 'actionable' ? '实质讨论/执行（已自动回写主会话）' : '纯闲聊/查信息（仅静默归档）'}`,
    '',
    '## 结构化纪要',
    '',
    markdown,
    '',
    '## 工具执行台账',
    '',
    toolLedgerLines.length > 0 ? toolLedgerLines.join('\n') : '- 本次通话未调用工具。',
    '',
    '## 完整逐字稿（AI 回复已按实际播放定位截断）',
    '',
    transcriptLines.length > 0 ? transcriptLines.join('\n') : '- 无对话内容。',
    ''
  ].join('\n')

  return {
    classification,
    markdown,
    archiveMarkdown,
    decisions,
    executedActions,
    followUps
  }
}
