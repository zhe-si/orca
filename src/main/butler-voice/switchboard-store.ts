import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DEFAULT_SWITCHBOARD_CONFIG,
  type ButlerVoiceScheduledCallback,
  type ButlerVoiceSwitchboardConfig
} from '../../packages/butler-voice/src'

export type SubscribedTaskCall = {
  id: string
  label: string
  sessionId?: string
  worktreeId?: string
  attentionKey?: string
  createdAt: number
}

export type PersistedSwitchboardState = {
  config: ButlerVoiceSwitchboardConfig
  scheduledCallbacks: ButlerVoiceScheduledCallback[]
  subscribedTasks: SubscribedTaskCall[]
}

export function defaultSwitchboardStatePath(): string {
  return join(homedir(), '.orca', 'butler-voice-switchboard.json')
}

function defaultState(): PersistedSwitchboardState {
  return {
    config: { ...DEFAULT_SWITCHBOARD_CONFIG },
    scheduledCallbacks: [],
    subscribedTasks: []
  }
}

function readNumber(record: Record<string, unknown>, key: string, fallback: number): number {
  const val = record[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

function normalizeConfig(raw: unknown): ButlerVoiceSwitchboardConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_SWITCHBOARD_CONFIG }
  }
  const obj = Object.fromEntries(Object.entries(raw))
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_SWITCHBOARD_CONFIG.enabled,
    awayMinMs: Math.max(0, readNumber(obj, 'awayMinMs', DEFAULT_SWITCHBOARD_CONFIG.awayMinMs)),
    aggregationWindowMs: Math.max(
      0,
      readNumber(obj, 'aggregationWindowMs', DEFAULT_SWITCHBOARD_CONFIG.aggregationWindowMs)
    ),
    ringTimeoutMs: Math.max(
      1_000,
      readNumber(obj, 'ringTimeoutMs', DEFAULT_SWITCHBOARD_CONFIG.ringTimeoutMs)
    ),
    dndStartHour: Math.min(
      23,
      Math.max(
        0,
        Math.round(readNumber(obj, 'dndStartHour', DEFAULT_SWITCHBOARD_CONFIG.dndStartHour))
      )
    ),
    dndStartMinute: Math.min(
      59,
      Math.max(
        0,
        Math.round(readNumber(obj, 'dndStartMinute', DEFAULT_SWITCHBOARD_CONFIG.dndStartMinute))
      )
    ),
    dndEndHour: Math.min(
      23,
      Math.max(0, Math.round(readNumber(obj, 'dndEndHour', DEFAULT_SWITCHBOARD_CONFIG.dndEndHour)))
    ),
    dndEndMinute: Math.min(
      59,
      Math.max(
        0,
        Math.round(readNumber(obj, 'dndEndMinute', DEFAULT_SWITCHBOARD_CONFIG.dndEndMinute))
      )
    ),
    silenceTimeoutMs: Math.max(
      0,
      readNumber(obj, 'silenceTimeoutMs', DEFAULT_SWITCHBOARD_CONFIG.silenceTimeoutMs)
    ),
    silenceConfirmMs: Math.max(
      1_000,
      readNumber(obj, 'silenceConfirmMs', DEFAULT_SWITCHBOARD_CONFIG.silenceConfirmMs)
    )
  }
}

function parseCallbackList(raw: unknown): ButlerVoiceScheduledCallback[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const out: ButlerVoiceScheduledCallback[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue
    }
    const obj = Object.fromEntries(Object.entries(entry))
    if (
      typeof obj.id !== 'string' ||
      typeof obj.title !== 'string' ||
      typeof obj.fireAt !== 'number'
    ) {
      continue
    }
    out.push({
      id: obj.id,
      ...(typeof obj.itemUid === 'string' ? { itemUid: obj.itemUid } : {}),
      ...(typeof obj.itemRef === 'string' ? { itemRef: obj.itemRef } : {}),
      ...(typeof obj.botId === 'string' ? { botId: obj.botId } : {}),
      ...(typeof obj.sessionId === 'string' ? { sessionId: obj.sessionId } : {}),
      ...(typeof obj.worktreeId === 'string' ? { worktreeId: obj.worktreeId } : {}),
      title: obj.title,
      reason: typeof obj.reason === 'string' ? obj.reason : '',
      ...(typeof obj.greeting === 'string' && obj.greeting.trim()
        ? { greeting: obj.greeting }
        : {}),
      fireAt: obj.fireAt,
      createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : Date.now(),
      ...(typeof obj.bypassDnd === 'boolean' ? { bypassDnd: obj.bypassDnd } : {}),
      ...(typeof obj.bypassDesktopAway === 'boolean'
        ? { bypassDesktopAway: obj.bypassDesktopAway }
        : {}),
      ...(typeof obj.bypassSwitchboardDisabled === 'boolean'
        ? { bypassSwitchboardDisabled: obj.bypassSwitchboardDisabled }
        : {})
    })
  }
  return out
}

function parseSubscribedList(raw: unknown): SubscribedTaskCall[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const out: SubscribedTaskCall[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue
    }
    const obj = Object.fromEntries(Object.entries(entry))
    if (typeof obj.id !== 'string' || typeof obj.label !== 'string') {
      continue
    }
    out.push({
      id: obj.id,
      label: obj.label,
      ...(typeof obj.sessionId === 'string' ? { sessionId: obj.sessionId } : {}),
      ...(typeof obj.worktreeId === 'string' ? { worktreeId: obj.worktreeId } : {}),
      ...(typeof obj.attentionKey === 'string' ? { attentionKey: obj.attentionKey } : {}),
      createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : Date.now()
    })
  }
  return out
}

export async function loadSwitchboardState(
  filePath = defaultSwitchboardStatePath()
): Promise<PersistedSwitchboardState> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return defaultState()
    }
    const obj = Object.fromEntries(Object.entries(parsed))
    return {
      config: normalizeConfig(obj.config),
      scheduledCallbacks: parseCallbackList(obj.scheduledCallbacks),
      subscribedTasks: parseSubscribedList(obj.subscribedTasks)
    }
  } catch {
    return defaultState()
  }
}

const writeQueues = new Map<string, Promise<void>>()

async function atomicWriteJson(filePath: string, payload: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(tmpPath, payload, 'utf8')
    try {
      await rename(tmpPath, filePath)
    } catch (renameErr) {
      const code =
        renameErr && typeof renameErr === 'object' && 'code' in renameErr ? renameErr.code : ''
      if (code === 'EPERM' || code === 'EBUSY') {
        await writeFile(filePath, payload, 'utf8')
        await unlink(tmpPath).catch(() => undefined)
      } else {
        throw renameErr
      }
    }
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

export function saveSwitchboardState(
  state: PersistedSwitchboardState,
  filePath = defaultSwitchboardStatePath()
): Promise<void> {
  const payload = JSON.stringify(state, null, 2)
  const previous = writeQueues.get(filePath) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(() => atomicWriteJson(filePath, payload))
  writeQueues.set(filePath, next)
  const cleanup = (): void => {
    if (writeQueues.get(filePath) === next) {
      writeQueues.delete(filePath)
    }
  }
  next.then(cleanup, cleanup)
  return next
}

export async function flushSwitchboardStateWrites(): Promise<void> {
  await Promise.allSettled(Array.from(writeQueues.values()))
}
