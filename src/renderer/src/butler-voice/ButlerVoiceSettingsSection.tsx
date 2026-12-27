import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { errorMessage } from '#shared/errors/error-message'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useTranslate } from '@/i18n/use-translate'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { SettingsGroup } from '@/components/settings/section-layout/SettingsGroup'
import {
  DEFAULT_BUTLER_VOICE_GATEWAY_URL,
  DEFAULT_BUTLER_VOICE_ID,
  DEFAULT_SWITCHBOARD_CONFIG,
  type ButlerVoiceGatewayConfigStatus,
  type ButlerVoiceSwitchboardConfig
} from '../../../packages/butler-voice/src'

const LOCAL_TARGET = { kind: 'local' as const }

async function persistButlerVoiceConfig(payload: {
  gatewayUrl: string
  apiKey?: string
  voice: string
}): Promise<{ ok: true; status: ButlerVoiceGatewayConfigStatus } | { ok: false; message: string }> {
  try {
    const status = await callRuntimeRpc<ButlerVoiceGatewayConfigStatus>(
      LOCAL_TARGET,
      'butlerVoice.saveConfig',
      {
        gatewayUrl: payload.gatewayUrl,
        ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
        voice: payload.voice,
        defaultAsrEnabled: true
      }
    )
    return { ok: true, status }
  } catch (error) {
    return { ok: false, message: errorMessage(error) }
  }
}

async function resetButlerVoiceConfig(): Promise<
  { ok: true; status: ButlerVoiceGatewayConfigStatus } | { ok: false; message: string }
> {
  try {
    const status = await callRuntimeRpc<ButlerVoiceGatewayConfigStatus>(
      LOCAL_TARGET,
      'butlerVoice.clearConfig'
    )
    return { ok: true, status }
  } catch (error) {
    return { ok: false, message: errorMessage(error) }
  }
}

async function persistSwitchboardConfig(
  patch: Partial<ButlerVoiceSwitchboardConfig>
): Promise<{ ok: true; config: ButlerVoiceSwitchboardConfig } | { ok: false; message: string }> {
  try {
    const config = await callRuntimeRpc<ButlerVoiceSwitchboardConfig>(
      LOCAL_TARGET,
      'butlerVoice.saveSwitchboardConfig',
      patch
    )
    return { ok: true, config }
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

function SwitchboardDndFields({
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
  return (
    <div className="space-y-2 border-t border-border/60 pt-3">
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

/** Settings panel for Butler Voice Gateway URL, sealed business API key, voice ID, and Switchboard DND rules. */
export function ButlerVoiceSettingsSection({
  onConfigChanged
}: {
  onConfigChanged?: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const [status, setStatus] = useState<ButlerVoiceGatewayConfigStatus | null>(null)
  const [gatewayUrl, setGatewayUrl] = useState(DEFAULT_BUTLER_VOICE_GATEWAY_URL)
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [voiceId, setVoiceId] = useState(DEFAULT_BUTLER_VOICE_ID)
  const [switchboard, setSwitchboard] = useState<ButlerVoiceSwitchboardConfig>(
    DEFAULT_SWITCHBOARD_CONFIG
  )
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    void callRuntimeRpc<ButlerVoiceGatewayConfigStatus>(LOCAL_TARGET, 'butlerVoice.getConfig')
      .then((next) => {
        if (!active) {
          return
        }
        setStatus(next)
        setGatewayUrl(next.gatewayUrl)
        setVoiceId(next.voice)
      })
      .catch(() => undefined)
    void callRuntimeRpc<ButlerVoiceSwitchboardConfig>(
      LOCAL_TARGET,
      'butlerVoice.getSwitchboardConfig'
    )
      .then((next) => {
        if (active) {
          setSwitchboard(next)
        }
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    const result = await persistButlerVoiceConfig({
      gatewayUrl: gatewayUrl.trim(),
      apiKey: apiKeyDraft.trim() || undefined,
      voice: voiceId.trim() || DEFAULT_BUTLER_VOICE_ID
    })
    setSaving(false)
    if (result.ok) {
      setStatus(result.status)
      setApiKeyDraft('')
      onConfigChanged?.()
      toast.success(
        t('butlerVoice.settings.saved', 'Butler Voice gateway settings saved securely.')
      )
    } else {
      toast.error(
        result.message ||
          t('butlerVoice.settings.saveFailed', 'Could not save Butler Voice gateway settings.')
      )
    }
  }

  const handleClear = async (): Promise<void> => {
    setSaving(true)
    const result = await resetButlerVoiceConfig()
    setSaving(false)
    if (result.ok) {
      setStatus(result.status)
      setApiKeyDraft('')
      onConfigChanged?.()
      toast.success(t('butlerVoice.settings.cleared', 'Butler Voice API key cleared.'))
    } else {
      toast.error(
        result.message ||
          t('butlerVoice.settings.clearFailed', 'Could not clear Butler Voice API key.')
      )
    }
  }

  const handleSaveSwitchboard = async (
    patch: Partial<ButlerVoiceSwitchboardConfig>
  ): Promise<void> => {
    setSaving(true)
    const result = await persistSwitchboardConfig(patch)
    setSaving(false)
    if (result.ok) {
      setSwitchboard(result.config)
      toast.success(
        t('butlerVoice.settings.switchboardSaved', 'Secretary switchboard schedule updated.')
      )
    } else {
      toast.error(result.message)
    }
  }

  return (
    <SettingsGroup
      id="butler-voice-secretary"
      title={t('butlerVoice.settings.title', 'Butler Voice Secretary & Streaming ASR')}
      description={t(
        'butlerVoice.settings.description',
        'Connect to your self-hosted voice gateway for full-duplex secretary calls and default Doubao streaming dictation.'
      )}
    >
      <div className="space-y-4 py-3">
        <div className="grid gap-1.5">
          <Label htmlFor="butler-voice-gateway-url">
            {t('butlerVoice.settings.gatewayUrlLabel', 'Voice gateway URL')}
          </Label>
          <Input
            id="butler-voice-gateway-url"
            value={gatewayUrl}
            onChange={(event) => setGatewayUrl(event.target.value)}
            placeholder={t(
              'butlerVoice.settings.gatewayUrlPlaceholder',
              'https://voice.zhesi.cc:8000'
            )}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="butler-voice-api-key">
            {t('butlerVoice.settings.apiKeyLabel', 'Business API key')}
          </Label>
          <Input
            id="butler-voice-api-key"
            type="password"
            value={apiKeyDraft}
            onChange={(event) => setApiKeyDraft(event.target.value)}
            placeholder={
              status?.configured
                ? t('butlerVoice.settings.apiKeySavedPlaceholder', 'Configured ({{masked}})', {
                    masked: status.maskedApiKey
                  })
                : t('butlerVoice.settings.apiKeyPlaceholder', 'Enter business API key')
            }
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="butler-voice-id">
            {t('butlerVoice.settings.voiceIdLabel', 'Secretary voice ID')}
          </Label>
          <Input
            id="butler-voice-id"
            value={voiceId}
            onChange={(event) => setVoiceId(event.target.value)}
            placeholder={t(
              'butlerVoice.settings.voiceIdPlaceholder',
              'zh_female_vv_jupiter_bigtts'
            )}
          />
        </div>

        <div className="flex items-center gap-2">
          <Button type="button" size="sm" disabled={saving} onClick={() => void handleSave()}>
            {t('butlerVoice.settings.saveButton', 'Save & set Doubao ASR default')}
          </Button>
          {status?.configured && !status.usingEnvApiKey ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void handleClear()}
            >
              {t('butlerVoice.settings.clearButton', 'Clear key')}
            </Button>
          ) : null}
        </div>

        <SwitchboardDndFields
          switchboard={switchboard}
          saving={saving}
          onChangeDraft={(patch) => setSwitchboard((prev) => ({ ...prev, ...patch }))}
          onSavePatch={(patch) => void handleSaveSwitchboard(patch)}
        />
      </div>
    </SettingsGroup>
  )
}
