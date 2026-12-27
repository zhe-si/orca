import { botHomeMailSession } from '../../../../bots/chats/bot-mail-chat'
import { botHomeFolder } from '../../../../bots/workspaces/bot-home'
import type { ButlerVoiceRuntimeHost } from '../../../../butler-voice/runtime-host-contract'
import { getRuntimeDesktopSurface } from '../../../construction/runtime-desktop-surface'
import type { RuntimeStore } from '../../../construction/runtime-store-contract'
import type { OrcaRuntimeService } from '../../../orca-runtime'
import { deliverQuestionAnswer } from '../../../orchestration/mailbox/questions/question-answer-delivery'
import { readSessionWorkers } from '../orchestration/worker/session-workers-method'
import { answerWorkerApproval } from '../orchestration/worker/worker-approval-answer'
import { ORCHESTRATION_WORKER_START_METHODS } from '../orchestration/worker/worker-start-method'

function createBotAndWorkerAdapters(
  runtime: OrcaRuntimeService
): Pick<
  ButlerVoiceRuntimeHost,
  | 'listBotItems'
  | 'getBotItem'
  | 'getBotItemEvents'
  | 'addBotItem'
  | 'commentBotItem'
  | 'snoozeBotItem'
  | 'setBotItemStatus'
  | 'listSessionWorkers'
  | 'readWorkerDetails'
  | 'replyWorkerQuestion'
  | 'approveWorkerPrompt'
  | 'spawnResearchWorker'
> {
  const actor = { kind: 'owner' as const, name: 'Owner' }
  return {
    listBotItems: async ({ botId, statuses, limit }) => {
      const page = await runtime.botItems.store().list({
        botId,
        statuses,
        limit,
        skipCounts: true
      })
      return page.items.map((item) => ({
        uid: item.uid,
        number: item.number,
        title: item.title,
        status: item.status,
        description: item.description,
        lastEventId: item.lastEventId
      }))
    },
    getBotItem: async (ref) => {
      const store = runtime.botItems.store()
      const clean = ref.replace(/^#/, '')
      const item = /^\d+$/.test(clean)
        ? await store.byNumber(Number(clean))
        : await store.get(clean)
      if (!item) {
        return null
      }
      return {
        uid: item.uid,
        number: item.number,
        title: item.title,
        status: item.status,
        description: item.description,
        lastEventId: item.lastEventId
      }
    },
    getBotItemEvents: (uid, limit) => runtime.botItems.store().events(uid, 0, limit),
    addBotItem: async ({ botId, title, description }) => {
      const bot = runtime.bots.list().find((entry) => entry.id === botId)
      if (!bot) {
        throw new Error(`Unknown bot: ${botId}`)
      }
      const homeSession = await botHomeMailSession(runtime, bot)
      const chatId = homeSession.replace(/^orca_session_id:/, '')
      const store = runtime.botItems.store()
      const outcome = await store.add(
        {
          ownerBotId: bot.id,
          chatId,
          source: { kind: 'home', title: bot.name },
          title,
          description,
          status: 'planned',
          links: []
        },
        { kind: 'bot', botId: bot.id, chatId }
      )
      const created = await store.get(outcome.uid)
      if (created) {
        runtime.botItems.changed([created])
      }
      return { uid: outcome.uid, number: created?.number }
    },
    commentBotItem: async (uid, text) => {
      const store = runtime.botItems.store()
      const outcome = await store.ownerComment(uid, text, actor)
      const updated = await store.get(uid)
      if (updated) {
        runtime.botItems.changed([updated])
      }
      void runtime.botItems.sendOwedMail().catch(() => undefined)
      return { eventId: outcome.eventId }
    },
    snoozeBotItem: async (uid, lastEventId, until) => {
      const store = runtime.botItems.store()
      await store.ownerSnooze({ items: [{ uid, othersLastEventId: lastEventId }], until }, actor)
      const updated = await store.get(uid)
      if (updated) {
        runtime.botItems.changed([updated])
      }
    },
    setBotItemStatus: async (uid, status, comment) => {
      const store = runtime.botItems.store()
      await store.ownerStatus({ uids: [uid], to: status, ...(comment ? { comment } : {}) }, actor)
      const updated = await store.get(uid)
      if (updated) {
        runtime.botItems.changed([updated])
      }
      void runtime.botItems.sendOwedMail().catch(() => undefined)
    },
    listSessionWorkers: async (sessionId) => {
      const workers = await readSessionWorkers(runtime, sessionId, {
        lostTerminalsEnded: true
      })
      return workers.map((worker) => ({
        dispatchId: worker.dispatchId,
        title: worker.title,
        state: worker.state,
        pendingQuestion: worker.pendingQuestion
      }))
    },
    readWorkerDetails: (dispatchId) => {
      const db = runtime.getOrchestrationDb()
      const dispatch = db.dispatches.getDispatchContextById(dispatchId)
      const worker = db.workerDispatches.getWorkerDispatch(dispatchId)
      const task = dispatch ? db.tasks.getTask(dispatch.task_id) : undefined
      return {
        dispatchId,
        state: worker?.state ?? dispatch?.status ?? 'unknown',
        progressNote: dispatch?.progress_note ?? null,
        taskTitle: task?.task_title ?? task?.display_name ?? null,
        result: task?.result ?? null,
        lastError: worker?.last_error ?? null
      }
    },
    replyWorkerQuestion: async (messageId, body) => {
      const db = runtime.getOrchestrationDb()
      const question = db.questions.getQuestion(messageId)
      if (!question) {
        return { ok: false, error: `找不到提问 ${messageId}` }
      }
      const run = db.runs.getRun(question.run_id)
      const answered = db.questions.answerQuestion({
        messageId: question.message_id,
        runId: question.run_id,
        consumerGeneration: run?.consumer_generation ?? 1,
        body
      })
      deliverQuestionAnswer(runtime, question)
      return { ok: true, answerId: answered.message.id, dispatchId: question.dispatch_id }
    },
    approveWorkerPrompt: ({ dispatchId, promptId, decision, reason }) =>
      answerWorkerApproval(
        { dispatch: dispatchId, prompt: promptId, decision, reason },
        { runtime },
        { answeredBy: 'person', reason: reason ?? null }
      ),
    spawnResearchWorker: async ({ sessionId, topic, instructions }) => {
      const method = ORCHESTRATION_WORKER_START_METHODS.find(
        (entry) => entry.name === 'orchestration.workerStart'
      )
      if (!method) {
        return undefined
      }
      const from = sessionId.startsWith('orca_session_id:')
        ? sessionId
        : `orca_session_id:${sessionId}`
      const spec = [
        '[只读背景调研 · 禁止修改代码或执行写操作]',
        `调研主题：${topic}`,
        `具体要求：${instructions}`,
        '请只读查证后，用 2–4 句通俗大白话先给结论再列最关键证据，通过 worker_done 回报。'
      ].join('\n')
      const receipt = await method.handler(
        {
          from,
          spec,
          taskTitle: `语音调研：${topic.slice(0, 48)}`,
          worktree: 'current'
        },
        { runtime }
      )
      if (receipt && typeof receipt === 'object') {
        if ('dispatchId' in receipt && typeof receipt.dispatchId === 'string') {
          return { dispatchId: receipt.dispatchId }
        }
        if ('dispatch_id' in receipt && typeof receipt.dispatch_id === 'string') {
          return { dispatchId: receipt.dispatch_id }
        }
      }
      return undefined
    }
  }
}

/** Thin one-way adapter binding OrcaRuntimeService to ButlerVoiceRuntimeHost. */
export function createButlerVoiceRuntimeHost(
  runtime: OrcaRuntimeService,
  getStore: () => RuntimeStore | null
): ButlerVoiceRuntimeHost {
  return {
    getSettingsAccess: () => {
      const store = getStore()
      const getSettings = store?.getSettings
      const updateSettings = store?.updateSettings
      if (!getSettings || !updateSettings) {
        return null
      }
      return {
        getVoiceSettings: () => getSettings.call(store).voice,
        updateVoiceSettings: (voice) =>
          updateSettings.call(store, { voice }, { notifyListeners: true })
      }
    },
    isDesktopAway: () => getRuntimeDesktopSurface().isAwayForMobileNotifications?.(),
    listBots: () =>
      runtime.bots.list().map((bot) => ({
        id: bot.id,
        name: bot.name,
        homeFolder: botHomeFolder(bot)
      })),
    botOfWorkspace: (worktreeId) => runtime.parts.bots.botOfWorkspace(worktreeId),
    listWorktrees: async () => {
      const worktrees = await runtime.parts.catalog.listResolvedWorktrees()
      return worktrees.map((w) => ({
        id: w.id,
        displayName: w.displayName,
        branch: w.branch
      }))
    },
    ensureStructuredAgentSessionHost: async () => {
      await runtime.ensureStructuredAgentSessionHost()
    },
    sendToTerminalPane: async (paneKey, text) => {
      for (const [ptyId, handle] of runtime.parts.records.handleByPtyId.entries()) {
        if (runtime.parts.records.ptyPaneKeys.collectWithRaw(ptyId).has(paneKey)) {
          await runtime.parts.input.sendTerminal(
            handle,
            { text, enter: true },
            { inputKind: 'driving' }
          )
          return true
        }
      }
      return false
    },
    listAiVaultSessions: (params) => runtime.listAiVaultSessions(params),
    listArtifacts: () => runtime.artifacts.list({}),
    readFileChunk: (worktreeId, relativePath, offset, length) =>
      runtime.readFileExplorerChunk(worktreeId, relativePath, offset, length),
    readFilePreview: (worktreeId, relativePath, maxBytes) =>
      runtime.readFileExplorerPreview(worktreeId, relativePath, maxBytes),
    ...createBotAndWorkerAdapters(runtime)
  }
}
