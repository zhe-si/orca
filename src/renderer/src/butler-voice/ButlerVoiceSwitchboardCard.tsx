import { useCallback, useEffect, useState } from 'react'
import { PhoneCall, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { errorMessage } from '#shared/errors/error-message'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useTranslate } from '@/i18n/use-translate'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import type {
  ButlerVoicePlaceOutboundCallResult,
  ButlerVoiceSignalingStatus,
  ButlerVoiceSwitchboardConfig
} from '../../../packages/butler-voice/src'
import { subscribeDesktopVoiceEvents } from './butler-voice-session-mount'

const LOCAL_TARGET = { kind: 'local' as const }

async function fetchSignalingStatus(): Promise<ButlerVoiceSignalingStatus | null> {
  try {
    return await callRuntimeRpc<ButlerVoiceSignalingStatus>(
      LOCAL_TARGET,
      'butlerVoice.getSignalingStatus'
    )
  } catch {
    return null
  }
}

async function invokeTestPhoneCall(payload: {
  title: string
  reason: string
  greeting: string
}): Promise<
  { ok: true; receipt: ButlerVoicePlaceOutboundCallResult } | { ok: false; message: string }
> {
  try {
    const receipt = await callRuntimeRpc<ButlerVoicePlaceOutboundCallResult>(
      LOCAL_TARGET,
      'butlerVoice.placeCall',
      payload
    )
    return { ok: true, receipt }
  } catch (error) {
    return { ok: false, message: errorMessage(error) }
  }
}

function formatHhMm(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

function parseHhMm(value: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) {
    return null
  }
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null
  }
  return { hour, minute }
}

function SwitchboardSignalingStatusBar({
  signalingStatus,
  refreshingStatus,
  testingCall,
  onRefresh,
  onTestCall
}: {
  signalingStatus: ButlerVoiceSignalingStatus | null
  refreshingStatus: boolean
  testingCall: boolean
  onRefresh: () => void
  onTestCall: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const signalingCount = signalingStatus?.signalingClientCount ?? 0
  const rpcCount = signalingStatus?.rpcSubscriberCount ?? 0
  const deviceSummary = (signalingStatus?.connectedDevices ?? [])
    .map((device) =>
      device.deviceName ? `${device.deviceName} (${device.remoteAddress})` : device.remoteAddress
    )
    .join('、')

  const capsuleTone =
    signalingCount > 0
      ? 'border-status-success-border bg-status-success-background text-status-success'
      : rpcCount > 0
        ? 'border-status-warning-border bg-status-warning-background text-status-warning-text'
        : 'border-border bg-muted/40 text-muted-foreground'

  const dotTone =
    signalingCount > 0
      ? 'bg-status-success'
      : rpcCount > 0
        ? 'bg-status-warning'
        : 'bg-muted-foreground/60'

  const capsuleText =
    signalingCount > 0
      ? t(
          'butlerVoice.settings.signalingOnline',
          'Keep-alive signaling online: {{count}} phone(s)',
          { count: signalingCount }
        )
      : rpcCount > 0
        ? t(
            'butlerVoice.settings.signalingForegroundOnly',
            'Foreground only ({{count}}) · background keep-alive offline',
            { count: rpcCount }
          )
        : t('butlerVoice.settings.signalingOffline', 'Keep-alive signaling offline (0 phones)')

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${capsuleTone}`}
            data-testid="butler-voice-signaling-capsule"
          >
            <span className={`size-1.5 rounded-full ${dotTone}`} />
            {capsuleText}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={refreshingStatus}
            aria-label={t('butlerVoice.settings.refreshSignaling', 'Refresh signaling status')}
            onClick={onRefresh}
          >
            <RefreshCw className={`size-3 ${refreshingStatus ? 'animate-spin' : ''}`} />
          </Button>
        </div>
        {deviceSummary ? (
          <p className="truncate text-[11px] text-muted-foreground">{deviceSummary}</p>
        ) : signalingStatus?.primaryUrl ? (
          <p className="truncate text-[11px] text-muted-foreground">{signalingStatus.primaryUrl}</p>
        ) : null}
      </div>
      <Button
        type="button"
        size="xs"
        variant="secondary"
        disabled={testingCall}
        onClick={onTestCall}
      >
        <PhoneCall className="mr-1 size-3" />
        {testingCall
          ? t('butlerVoice.settings.testingPhoneCall', 'Ringing phone…')
          : t('butlerVoice.settings.testPhoneCallButton', 'Test phone call now')}
      </Button>
    </div>
  )
}

/**
 * Switchboard controls inside Desktop Voice Settings:
 * - Real-time keep-alive signaling phone count status capsule (online / foreground-only / offline)
 * - One-click "Test phone call now" button bypassing DND/desktopAway to verify real phone ringing
 * - Passive switchboard toggle and Do-Not-Disturb schedule
 */
export function ButlerVoiceSwitchboardCard({
  switchboard,
  saving,
  onChangeDraft,
  onSavePatch
}: {
  switchboard: ButlerVoiceSwitchboardConfig
  saving: boolean
  onChangeDraft: (patch: Partial<ButlerVoiceSwitchboardConfig>) => void
  onSavePatch: (patch: Partial<ButlerVoiceSwitchboardConfig>) => void
}): React.JSX.Element {
  const t = useTranslate()
  const [signalingStatus, setSignalingStatus] = useState<ButlerVoiceSignalingStatus | null>(null)
  const [refreshingStatus, setRefreshingStatus] = useState(false)
  const [testingCall, setTestingCall] = useState(false)

  const refreshStatus = useCallback(async () => {
    setRefreshingStatus(true)
    const next = await fetchSignalingStatus()
    if (next) {
      setSignalingStatus(next)
    }
    setRefreshingStatus(false)
  }, [])

  useEffect(() => {
    let active = true
    let unsub: (() => void) | null = null
    void refreshStatus()
    void subscribeDesktopVoiceEvents(LOCAL_TARGET, { role: 'desktop' }, (event) => {
      if (active && event.type === 'signaling-status') {
        setSignalingStatus(event.status)
      }
    }).then((dispose) => {
      if (!active) {
        dispose?.()
      } else {
        unsub = dispose
      }
    })
    return () => {
      active = false
      unsub?.()
    }
  }, [refreshStatus])

  const handleTestPhoneCall = async (): Promise<void> => {
    setTestingCall(true)
    const outcome = await invokeTestPhoneCall({
      title: t('butlerVoice.settings.testCallTitle', 'Switchboard Test Call'),
      reason: t(
        'butlerVoice.settings.testCallReason',
        'One-click test call from desktop to verify phone ringing and answer flow.'
      ),
      greeting: t(
        'butlerVoice.settings.testCallGreeting',
        'Boss, this is a one-click test call from desktop. Hearing me confirms your incoming call channel is working.'
      )
    })
    setTestingCall(false)
    if (!outcome.ok) {
      toast.error(outcome.message)
      return
    }
    const { receipt } = outcome
    void refreshStatus()
    if (!receipt.ok) {
      toast.error(
        receipt.error ||
          t(
            'butlerVoice.settings.testCallNoDevice',
            'No connected phone keep-alive signaling channel found (0 devices).'
          )
      )
      return
    }
    if (receipt.status === 'injected') {
      toast.success(
        t(
          'butlerVoice.settings.testCallInjected',
          'You are already on a call; test notice was injected into the active conversation.'
        )
      )
      return
    }
    if (receipt.warning) {
      toast.warning(receipt.warning)
      return
    }
    toast.success(
      t(
        'butlerVoice.settings.testCallSent',
        'Test incoming call sent to {{count}} connected phone(s).',
        { count: Math.max(receipt.signalingClientCount, receipt.rpcSubscriberCount) }
      )
    )
  }

  return (
    <div className="space-y-3 border-t border-border/60 pt-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-xs font-medium text-foreground">
            {t('butlerVoice.settings.switchboardTitle', 'P0 Incoming Call Switchboard')}
          </p>
          <p className="text-[11px] text-muted-foreground">
            {t(
              'butlerVoice.settings.switchboardDesc',
              'Only rings your phone when away from desktop >= 2m for Needs-You or scheduled callbacks; quiet during DND.'
            )}
          </p>
        </div>
        <Button
          type="button"
          size="xs"
          variant={switchboard.enabled ? 'default' : 'outline'}
          disabled={saving}
          onClick={() => onSavePatch({ enabled: !switchboard.enabled })}
        >
          {switchboard.enabled
            ? t('butlerVoice.settings.enabled', 'Enabled')
            : t('butlerVoice.settings.disabled', 'Disabled')}
        </Button>
      </div>

      <SwitchboardSignalingStatusBar
        signalingStatus={signalingStatus}
        refreshingStatus={refreshingStatus}
        testingCall={testingCall}
        onRefresh={() => void refreshStatus()}
        onTestCall={() => void handleTestPhoneCall()}
      />

      <div className="grid grid-cols-2 gap-2">
        <div className="grid gap-1">
          <Label htmlFor="butler-voice-dnd-start">
            {t('butlerVoice.settings.dndStartTime', 'DND start time')}
          </Label>
          <Input
            id="butler-voice-dnd-start"
            type="time"
            value={formatHhMm(switchboard.dndStartHour, switchboard.dndStartMinute ?? 0)}
            onChange={(event) => {
              const parsed = parseHhMm(event.target.value)
              if (parsed) {
                onChangeDraft({ dndStartHour: parsed.hour, dndStartMinute: parsed.minute })
              }
            }}
            onBlur={() =>
              onSavePatch({
                dndStartHour: switchboard.dndStartHour,
                dndStartMinute: switchboard.dndStartMinute ?? 0
              })
            }
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="butler-voice-dnd-end">
            {t('butlerVoice.settings.dndEndTime', 'DND end time')}
          </Label>
          <Input
            id="butler-voice-dnd-end"
            type="time"
            value={formatHhMm(switchboard.dndEndHour, switchboard.dndEndMinute)}
            onChange={(event) => {
              const parsed = parseHhMm(event.target.value)
              if (parsed) {
                onChangeDraft({ dndEndHour: parsed.hour, dndEndMinute: parsed.minute })
              }
            }}
            onBlur={() =>
              onSavePatch({
                dndEndHour: switchboard.dndEndHour,
                dndEndMinute: switchboard.dndEndMinute
              })
            }
          />
        </div>
      </div>
    </div>
  )
}
