import type {
  ButlerVoiceIncomingCallEvent,
  ButlerVoicePlaceOutboundCallInput,
  ButlerVoicePlaceOutboundCallResult,
  ButlerVoiceScheduledCallback,
  ButlerVoiceSwitchboardAgendaItem,
  ButlerVoiceSwitchboardConfig
} from '../../packages/butler-voice/src'
import type { ButlerVoiceRuntimeHost } from './runtime-host-contract'
import {
  EXPIRED_CALLBACK_GRACE_MS,
  FOREGROUND_ONLY_OUTBOUND_WARNING,
  MAX_NO_DEVICE_CALLBACK_RETRIES,
  NO_DEVICE_CALLBACK_RETRY_DELAY_MS,
  NO_DEVICE_OUTBOUND_ERROR,
  SCHEDULED_NO_DEVICE_WARNING,
  buildCallbackAgendaItem,
  buildOutboundAgendaItem,
  checkSwitchboardCallGates,
  type ScheduleCallbackInput,
  type SwitchboardDeliverySnapshot
} from './switchboard-formatters'

export type OutboundCallHost = {
  now: () => number
  getConfig: () => ButlerVoiceSwitchboardConfig
  isDesktopAwayEligible: (nowMs: number) => boolean
  getActiveCall: () => { callId: string; voiceSessionId: string } | null
  readDeliverySnapshot: () => SwitchboardDeliverySnapshot
  scheduleCallback: (input: ScheduleCallbackInput) => Promise<ButlerVoiceScheduledCallback>
  injectAgenda: (item: ButlerVoiceSwitchboardAgendaItem) => Promise<void>
  emitImmediate: (
    agenda: ButlerVoiceSwitchboardAgendaItem[],
    greetingOverride?: string,
    nowMs?: number
  ) => ButlerVoiceIncomingCallEvent
}

export async function runPlaceOutboundCall(
  input: ButlerVoicePlaceOutboundCallInput,
  host: OutboundCallHost
): Promise<ButlerVoicePlaceOutboundCallResult> {
  const title = input.title.trim()
  if (!title) {
    throw new Error('Outbound call requires a non-empty title')
  }
  const reason = input.reason.trim()
  const greeting = input.greeting?.trim() || undefined
  const bypass = {
    bypassDnd: input.bypassDnd ?? true,
    bypassDesktopAway: input.bypassDesktopAway ?? true,
    bypassSwitchboardDisabled: input.bypassSwitchboardDisabled ?? true
  }
  const delaySeconds =
    typeof input.delaySeconds === 'number' && Number.isFinite(input.delaySeconds)
      ? Math.max(0, input.delaySeconds)
      : 0
  const delivery = host.readDeliverySnapshot()

  if (delaySeconds > 0) {
    const scheduledForMs = host.now() + Math.round(delaySeconds * 1000)
    const callback = await host.scheduleCallback({
      ...input,
      title,
      reason,
      greeting,
      fireAt: scheduledForMs,
      ...bypass
    })
    const noDeviceNow = delivery.signalingClientCount === 0 && delivery.rpcSubscriberCount === 0
    return {
      ok: true,
      status: 'scheduled',
      callId: callback.id,
      callbackId: callback.id,
      scheduledForMs,
      ...delivery,
      ...(noDeviceNow ? { warning: SCHEDULED_NO_DEVICE_WARNING } : {})
    }
  }

  const nowMs = host.now()
  const suppression = checkSwitchboardCallGates(
    nowMs,
    host.getConfig(),
    host.isDesktopAwayEligible(nowMs),
    bypass
  )
  if (suppression) {
    return { ok: false, status: 'suppressed', callId: '', ...delivery, error: suppression }
  }
  const agendaItem = buildOutboundAgendaItem(input, title, reason, nowMs)
  const active = host.getActiveCall()
  if (active) {
    await host.injectAgenda(agendaItem)
    return { ok: true, status: 'injected', callId: active.callId, ...delivery }
  }
  if (delivery.signalingClientCount === 0 && delivery.rpcSubscriberCount === 0) {
    return {
      ok: false,
      status: 'no_device',
      callId: '',
      ...delivery,
      error: NO_DEVICE_OUTBOUND_ERROR
    }
  }
  const call = host.emitImmediate([agendaItem], greeting, nowMs)
  const foregroundOnly = delivery.signalingClientCount === 0 && delivery.rpcSubscriberCount > 0
  return {
    ok: true,
    status: 'ringing',
    callId: call.callId,
    ...delivery,
    ...(foregroundOnly ? { warning: FOREGROUND_ONLY_OUTBOUND_WARNING } : {})
  }
}

export type ScheduledCallbackFireHost = {
  runtimeHost: ButlerVoiceRuntimeHost
  isDisposed: () => boolean
  hasScheduledCallback: (id: string) => boolean
  removePersistedCallback: (id: string) => void
  armCallbackTimer: (callback: ButlerVoiceScheduledCallback, overrideDelayMs?: number) => void
  getRetryCount: (id: string) => number
  setRetryCount: (id: string, count: number) => void
  now: () => number
  getConfig: () => ButlerVoiceSwitchboardConfig
  isDesktopAwayEligible: (nowMs: number) => boolean
  getActiveCall: () => { callId: string; voiceSessionId: string } | null
  getDeliverySnapshot?: () => SwitchboardDeliverySnapshot
  injectAgenda: (item: ButlerVoiceSwitchboardAgendaItem) => Promise<void>
  emitImmediate: (
    agenda: ButlerVoiceSwitchboardAgendaItem[],
    greetingOverride?: string,
    nowMs?: number
  ) => ButlerVoiceIncomingCallEvent
  enqueueAgenda: (item: ButlerVoiceSwitchboardAgendaItem) => void
}

export async function runFireScheduledCallback(
  callback: ButlerVoiceScheduledCallback,
  host: ScheduledCallbackFireHost
): Promise<void> {
  if (host.isDisposed() || !host.hasScheduledCallback(callback.id)) {
    return
  }
  const nowMs = host.now()
  // Guard against system clock rollback or capped setTimeout waking early.
  if (callback.fireAt - nowMs > 1_000) {
    host.armCallbackTimer(callback)
    return
  }
  if (nowMs - callback.fireAt > EXPIRED_CALLBACK_GRACE_MS) {
    console.warn(`[butler-voice] Skipping expired callback ${callback.id} ("${callback.title}")`)
    host.removePersistedCallback(callback.id)
    return
  }

  const lookupRef = callback.itemUid ?? callback.itemRef
  if (lookupRef) {
    try {
      const item = await host.runtimeHost.getBotItem(lookupRef)
      if (host.isDisposed()) {
        return
      }
      if (!item || item.status === 'done' || item.status === 'canceled') {
        host.removePersistedCallback(callback.id)
        return
      }
    } catch {
      if (host.isDisposed()) {
        return
      }
    }
  }

  const agendaItem = buildCallbackAgendaItem(callback, nowMs)
  if (host.getActiveCall()) {
    host.removePersistedCallback(callback.id)
    await host.injectAgenda(agendaItem)
    return
  }
  const flags = {
    bypassDnd: callback.bypassDnd === true,
    bypassDesktopAway: callback.bypassDesktopAway === true,
    bypassSwitchboardDisabled: callback.bypassSwitchboardDisabled === true
  }
  if (
    checkSwitchboardCallGates(nowMs, host.getConfig(), host.isDesktopAwayEligible(nowMs), flags)
  ) {
    host.removePersistedCallback(callback.id)
    return
  }
  if (host.getDeliverySnapshot) {
    const delivery = host.getDeliverySnapshot()
    if (delivery.signalingClientCount === 0 && delivery.rpcSubscriberCount === 0) {
      const attempts = host.getRetryCount(callback.id)
      if (attempts < MAX_NO_DEVICE_CALLBACK_RETRIES) {
        host.setRetryCount(callback.id, attempts + 1)
        console.warn(
          `[butler-voice] Scheduled callback ${callback.id} deferred (0 devices connected; retry ${attempts + 1}/${MAX_NO_DEVICE_CALLBACK_RETRIES})`
        )
        host.armCallbackTimer(callback, NO_DEVICE_CALLBACK_RETRY_DELAY_MS)
        return
      }
      console.warn(
        `[butler-voice] Scheduled callback ${callback.id} ("${callback.title}") dropped after ${attempts} retries with 0 connected devices`
      )
      host.removePersistedCallback(callback.id)
      return
    }
  }

  host.removePersistedCallback(callback.id)
  if (
    flags.bypassDnd ||
    flags.bypassDesktopAway ||
    flags.bypassSwitchboardDisabled ||
    callback.greeting
  ) {
    host.emitImmediate([agendaItem], callback.greeting, nowMs)
    return
  }
  host.enqueueAgenda(agendaItem)
}
