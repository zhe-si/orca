import type { VoiceMessageItem } from './voice-protocol'

export const BRIEF_MAX_ESTIMATED_TOKENS = 3_800
const BRIEF_MAX_OPENING_TURNS = 10
const BRIEF_MAX_TURN_CHARS = 360

export type BriefSourceTurn = {
  role: 'user' | 'assistant'
  text: string
}

export type BriefSourceInput = {
  targetLabel: string
  workspaceSummary?: string
  botSoulExcerpt?: string
  botMemoryExcerpt?: string
  recentTurns: readonly BriefSourceTurn[]
  needsYouSummaries: readonly string[]
  activeWorkerSummaries: readonly string[]
}

export type AssembledBrief = {
  systemPrompt: string
  openingContext: VoiceMessageItem[]
  greeting: string
  targetSummary: string
  estimatedTokens: number
}

/** Rough mixed CJK/ASCII token estimate (~1.5 chars/token for Chinese, ~4 chars/token for ASCII). */
export function estimatePromptTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0x4e00 && code <= 0x9fff) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk * 0.72 + other * 0.28)
}

/** Strip fenced code blocks, verbose tool JSON dumps and excessive whitespace for spoken context. */
export function stripTranscriptNoise(raw: string, maxChars = BRIEF_MAX_TURN_CHARS): string {
  const withoutCode = raw
    .replace(/```[\s\S]*?```/g, '[已省略代码片段]')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
    .replace(/\{[\s\S]{180,}\}/g, '[已省略结构化日志]')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (withoutCode.length <= maxChars) {
    return withoutCode
  }
  return `${withoutCode.slice(0, maxChars - 1)}…`
}

/** Normalize raw turns into alternating user/assistant pairs acceptable by voice dialog_context (<= 20 pairs). */
export function normalizeOpeningContextPairs(
  turns: readonly BriefSourceTurn[],
  maxPairs = BRIEF_MAX_OPENING_TURNS
): VoiceMessageItem[] {
  const collapsed: VoiceMessageItem[] = []
  for (const turn of turns) {
    const clean = stripTranscriptNoise(turn.text)
    if (!clean) {
      continue
    }
    const prev = collapsed.at(-1)
    if (prev && prev.role === turn.role) {
      prev.text = stripTranscriptNoise(`${prev.text}；${clean}`, BRIEF_MAX_TURN_CHARS)
    } else {
      collapsed.push({ role: turn.role, text: clean })
    }
  }
  while (collapsed.length > 0 && collapsed[0].role !== 'user') {
    collapsed.shift()
  }
  if (collapsed.length % 2 === 1) {
    collapsed.pop()
  }
  const maxItems = Math.min(maxPairs, 20) * 2
  return collapsed.length > maxItems ? collapsed.slice(-maxItems) : collapsed
}

export function buildSecretarySystemPrompt(input: BriefSourceInput): string {
  const sections: string[] = [
    [
      '你是老板的贴身语音秘书，正在和老板通实时语音电话。',
      '【电话口语铁律】',
      '1. 说话像一位极高水准的真人贴身秘书给老板打电话：先给结论，再讲最关键的 1 到 2 个利害权衡，每次用 2 到 4 句通俗大白话把事情讲透，不啰嗦、不念稿。',
      '2. 绝对禁止复述命令行、参数名、代码标识符、文件路径栈、JSON 字段名或逐条念日志。',
      '3. 需要请示决策时，只用大白话讲清楚三件事：发生了什么事、核心影响是什么、你建议选哪个。',
      '【全授权执行与请示边界】',
      '4. 老板已默认给你全部执行授权：只要老板意图清楚，直接调用工具落库、回复待办、审批 Worker、派后台调研或直接发指令给主会话，绝不要机械要求老板复述命令或做多余二次确认。',
      '5. 只有当你自己判断需求存在真实歧义、多种方案利害难分或把握不准时，才主动开口向老板请示。',
      '6. 挂断后系统不会再弹二次确认弹窗，会直接把敲定的结论自动发给主会话开工；所以任何需要老板拍板的细节，务必在挂断前口头确认清楚。',
      '【工具与后台调研纪律】',
      '7. 缺少前文或文件细节就立刻调工具查，不要瞎猜；预计超过 5 秒的跨文件排查或深度调研，直接调 dispatch_background_research 派给后台处理，先告诉老板已经派人去查，查完结果会自动送回来。',
      '8. 老板要求几分钟/几秒后再打回拨（如“5分钟后打给我提醒”）直接调 schedule_callback；老板表达要挂断（如“行先这样”“挂了吧”“没事了”）时，简短礼貌道别并调用 end_voice_call。'
    ].join('\n'),
    `【当前工作现场】${input.targetLabel}`
  ]

  if (input.workspaceSummary) {
    sections.push(`工作区概况：${stripTranscriptNoise(input.workspaceSummary, 260)}`)
  }
  if (input.botSoulExcerpt) {
    sections.push(`当前 Bot 职责摘要：${stripTranscriptNoise(input.botSoulExcerpt, 360)}`)
  }
  if (input.botMemoryExcerpt) {
    sections.push(`关键长期记忆：${stripTranscriptNoise(input.botMemoryExcerpt, 360)}`)
  }
  if (input.needsYouSummaries.length > 0) {
    sections.push(
      `待老板拍板事项（${input.needsYouSummaries.length} 项）：\n${input.needsYouSummaries
        .slice(0, 5)
        .map((line, i) => `${i + 1}. ${stripTranscriptNoise(line, 120)}`)
        .join('\n')}`
    )
  }
  if (input.activeWorkerSummaries.length > 0) {
    sections.push(
      `当前活跃 Workers（${input.activeWorkerSummaries.length} 个）：\n${input.activeWorkerSummaries
        .slice(0, 5)
        .map((line, i) => `${i + 1}. ${stripTranscriptNoise(line, 120)}`)
        .join('\n')}`
    )
  }
  return sections.join('\n\n')
}

export function assembleSessionBrief(input: BriefSourceInput): AssembledBrief {
  let systemPrompt = buildSecretarySystemPrompt(input)
  let openingContext = normalizeOpeningContextPairs(input.recentTurns, BRIEF_MAX_OPENING_TURNS)

  const measure = (): number =>
    estimatePromptTokens(systemPrompt) +
    openingContext.reduce((total, item) => total + estimatePromptTokens(item.text) + 4, 0)

  while (measure() > BRIEF_MAX_ESTIMATED_TOKENS && openingContext.length > 2) {
    openingContext = openingContext.slice(2)
  }
  if (measure() > BRIEF_MAX_ESTIMATED_TOKENS) {
    systemPrompt = `${systemPrompt.slice(0, 3200)}…`
  }

  const pendingNote =
    input.needsYouSummaries.length > 0
      ? `手头有 ${input.needsYouSummaries.length} 件待拍板的事，`
      : ''
  const greeting = `老板在呢，${pendingNote}直接说。`

  return {
    systemPrompt,
    openingContext,
    greeting,
    targetSummary: input.targetLabel,
    estimatedTokens: measure()
  }
}
