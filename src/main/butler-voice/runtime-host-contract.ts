import type { getDefaultVoiceSettings } from '#shared/orca-profiles/constants'

type VoiceSettings = ReturnType<typeof getDefaultVoiceSettings>

export type ButlerVoiceBotInfo = {
  id: string
  name: string
  homeFolder: string | null
}

export type ButlerVoiceBotItemStatus =
  | 'planned'
  | 'working'
  | 'needs_you'
  | 'waiting'
  | 'done'
  | 'canceled'

export type ButlerVoiceBotItemSummary = {
  uid: string
  number: number
  title: string
  status: string
  description?: string | null
  lastEventId: number
}

export type ButlerVoiceWorkerSummary = {
  dispatchId: string
  title: string
  state: string
  pendingQuestion?: boolean
}

export type ButlerVoiceWorkerDetails = {
  dispatchId: string
  state: string
  progressNote: string | null
  taskTitle: string | null
  result: string | null
  lastError: string | null
}

export type ButlerVoiceWorktreeSummary = {
  id: string
  displayName?: string | null
  branch?: string | null
}

export type ButlerVoiceSettingsAccess = {
  getVoiceSettings: () => VoiceSettings | undefined
  updateVoiceSettings: (next: VoiceSettings) => void
}

/**
 * Narrow runtime host contract injected from `src/main/runtime/` into `src/main/butler-voice/`.
 * Keeps `src/main/butler-voice/` strictly acyclic with `src/main/runtime/` and `src/main/speech/`.
 */
export type ButlerVoiceRuntimeHost = {
  getSettingsAccess: () => ButlerVoiceSettingsAccess | null
  /** Live desktop away/locked check from RuntimeDesktopSurface (undefined when headless/unknown). */
  isDesktopAway?: () => boolean | undefined
  listBots: () => ButlerVoiceBotInfo[]
  botOfWorkspace: (worktreeId: string) => string | null
  listWorktrees: () => Promise<ButlerVoiceWorktreeSummary[]>
  ensureStructuredAgentSessionHost: () => Promise<void>
  sendToTerminalPane: (paneKey: string, text: string) => Promise<boolean>
  listAiVaultSessions: (params: { limit: number }) => Promise<unknown>
  listArtifacts: () => Promise<unknown>
  readFileChunk: (
    worktreeId: string,
    relativePath: string,
    offset: number,
    length: number
  ) => Promise<unknown>
  readFilePreview: (worktreeId: string, relativePath: string, maxBytes: number) => Promise<unknown>
  listBotItems: (params: {
    botId: string
    statuses: readonly ButlerVoiceBotItemStatus[]
    limit: number
  }) => Promise<ButlerVoiceBotItemSummary[]>
  getBotItem: (ref: string) => Promise<ButlerVoiceBotItemSummary | null>
  getBotItemEvents: (uid: string, limit: number) => Promise<unknown>
  addBotItem: (params: {
    botId: string
    title: string
    description?: string
  }) => Promise<{ uid: string; number?: number }>
  commentBotItem: (uid: string, text: string) => Promise<{ eventId: number | null }>
  snoozeBotItem: (uid: string, lastEventId: number, until: number) => Promise<void>
  setBotItemStatus: (
    uid: string,
    status: ButlerVoiceBotItemStatus,
    comment?: string
  ) => Promise<void>
  listSessionWorkers: (sessionId: string) => Promise<ButlerVoiceWorkerSummary[]>
  readWorkerDetails: (dispatchId: string) => ButlerVoiceWorkerDetails
  replyWorkerQuestion: (
    messageId: string,
    body: string
  ) => Promise<{ ok: true; answerId: string; dispatchId: string } | { ok: false; error: string }>
  approveWorkerPrompt: (params: {
    dispatchId: string
    promptId: string
    decision: 'allow' | 'allowForSession' | 'deny'
    reason?: string
  }) => Promise<unknown>
  spawnResearchWorker?: (params: {
    sessionId: string
    topic: string
    instructions: string
  }) => Promise<{ dispatchId?: string } | undefined>
}
