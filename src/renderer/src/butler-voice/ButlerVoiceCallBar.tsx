import { useEffect, useState } from 'react'
import {
  ChevronDown,
  ChevronUp,
  Hand,
  Mic,
  MicOff,
  PhoneIncoming,
  PhoneOff,
  Smartphone,
  Sparkles,
  X
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { installWindowVisibilityInterval } from '@/lib/window-activity/window-visibility-interval'
import type {
  ButlerVoiceCallPhase,
  ButlerVoiceCompanionCard,
  ButlerVoiceTranscriptTurn
} from '../../../packages/butler-voice/src'
import {
  claimDesktopHandoff,
  dismissButlerVoiceError,
  executeButlerVoiceCardAction,
  handoffDesktopCallToMobile,
  hangUpButlerVoiceCall,
  interruptButlerVoice,
  subscribeDesktopButlerVoiceHandoffs,
  toggleButlerVoiceDrawer,
  toggleButlerVoiceMute,
  useButlerVoiceCallStore
} from './butler-voice-store'

const LOCAL_TARGET = { kind: 'local' as const }

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function useElapsedCallSeconds(startedAt: number | null, running: boolean): number {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!running || startedAt === null) {
      return
    }
    return installWindowVisibilityInterval({
      intervalMs: 1_000,
      run: () => {
        setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1_000)))
      }
    })
  }, [running, startedAt])
  return running && startedAt !== null ? elapsed : 0
}

function phaseDotClass(phase: ButlerVoiceCallPhase): string {
  switch (phase) {
    case 'listening':
      return 'bg-status-success animate-pulse'
    case 'speaking':
      return 'bg-primary animate-pulse'
    case 'tool_pending':
      return 'bg-status-warning animate-pulse'
    case 'connecting':
    case 'ending':
      return 'bg-muted-foreground animate-pulse'
    case 'idle':
    case 'error':
      return 'bg-destructive'
  }
}

function ButlerVoiceDrawer({
  companionCards,
  turns
}: {
  companionCards: ButlerVoiceCompanionCard[]
  turns: ButlerVoiceTranscriptTurn[]
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <div
      data-testid="butler-voice-drawer"
      className="scrollbar-sleek max-h-56 space-y-2 overflow-y-auto border-t border-border/60 bg-muted/30 px-3 py-2 text-xs"
    >
      {companionCards.length > 0 ? (
        <div className="space-y-1.5">
          {companionCards.map((card) => (
            <div key={card.id} className="rounded-md border border-border bg-card px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">{card.title}</span>
                <span className="text-[11px] text-muted-foreground">{card.summary}</span>
              </div>
              {card.items && card.items.length > 0 ? (
                <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                  {card.items.map((item) => (
                    <li key={item.id} className="truncate">
                      {item.id} · {item.title}
                    </li>
                  ))}
                </ul>
              ) : null}
              {card.details ? (
                <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-[11px] text-muted-foreground">
                  {card.details}
                </p>
              ) : null}
              {card.actions && card.actions.length > 0 ? (
                <div
                  data-testid="butler-voice-card-actions"
                  className="mt-2 flex flex-wrap items-center gap-1.5"
                >
                  {card.actions.map((action) => (
                    <Button
                      key={action.id}
                      type="button"
                      size="xs"
                      variant={
                        action.kind === 'primary'
                          ? 'default'
                          : action.kind === 'destructive'
                            ? 'destructive'
                            : 'secondary'
                      }
                      onClick={() => void executeButlerVoiceCardAction(action)}
                    >
                      {action.label}
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {turns.length > 0 ? (
        <div className="space-y-1">
          {turns.slice(-6).map((turn) => (
            <div
              key={`${turn.role}-${turn.timestamp}-${turn.text.slice(0, 16)}`}
              className="leading-relaxed"
            >
              <span className="mr-1.5 font-medium text-foreground">
                {turn.role === 'user'
                  ? t('butlerVoice.drawer.you', 'You')
                  : t('butlerVoice.drawer.secretary', 'Secretary')}
              </span>
              <span className="text-muted-foreground">
                {turn.role === 'assistant' && turn.playedText !== undefined
                  ? turn.playedText
                  : turn.text}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground">
          {t('butlerVoice.drawer.empty', 'Live subtitles and companion cards will appear here.')}
        </p>
      )}
    </div>
  )
}

/**
 * Non-blocking embedded top voice bar rendered inside the chat pane:
 * never obscures the transcript or code editor; supports interactive micro-cards and desktop <-> phone handoff.
 */
export function ButlerVoiceCallBar({
  sessionId
}: {
  sessionId?: string | null
}): React.JSX.Element | null {
  const t = useTranslate()
  const phase = useButlerVoiceCallStore((s) => s.phase)
  const callSessionId = useButlerVoiceCallStore((s) => s.target?.sessionId)
  const startedAt = useButlerVoiceCallStore((s) => s.startedAt)
  const muted = useButlerVoiceCallStore((s) => s.muted)
  const drawerExpanded = useButlerVoiceCallStore((s) => s.drawerExpanded)
  const userSubtitle = useButlerVoiceCallStore((s) => s.userSubtitle)
  const assistantSubtitle = useButlerVoiceCallStore((s) => s.assistantSubtitle)
  const turns = useButlerVoiceCallStore((s) => s.turns)
  const companionCards = useButlerVoiceCallStore((s) => s.companionCards)
  const pendingSpeechCount = useButlerVoiceCallStore((s) => s.pendingSpeechCount)
  const pendingHandoff = useButlerVoiceCallStore((s) => s.pendingHandoff)
  const errorMessage = useButlerVoiceCallStore((s) => s.errorMessage)

  useEffect(() => subscribeDesktopButlerVoiceHandoffs(LOCAL_TARGET), [])

  const matchesPane = !sessionId || !callSessionId || callSessionId === sessionId
  const active = phase !== 'idle' && matchesPane
  const running =
    active &&
    (phase === 'connecting' ||
      phase === 'listening' ||
      phase === 'speaking' ||
      phase === 'tool_pending')
  const elapsedSeconds = useElapsedCallSeconds(startedAt, running)

  if (!active && pendingHandoff && pendingHandoff.direction === 'mobile-to-desktop') {
    return (
      <div
        data-testid="butler-voice-handoff-banner"
        className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card/95 px-3 py-1.5 text-xs"
      >
        <span className="flex items-center gap-1.5 text-foreground">
          <PhoneIncoming className="size-3.5 text-status-success" />
          {t('butlerVoice.handoff.incomingFromMobile', 'Voice call transferred from phone')}
        </span>
        <Button
          type="button"
          size="xs"
          variant="default"
          onClick={() => void claimDesktopHandoff(LOCAL_TARGET, pendingHandoff)}
        >
          {t('butlerVoice.handoff.pickup', 'Continue here')}
        </Button>
      </div>
    )
  }

  if (!active) {
    return null
  }

  if (phase === 'error') {
    return (
      <div
        data-testid="butler-voice-call-bar"
        className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
      >
        <span className="truncate">
          {errorMessage || t('butlerVoice.error.generic', 'Voice secretary connection failed')}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('butlerVoice.bar.dismissError', 'Dismiss voice error')}
          onClick={dismissButlerVoiceError}
        >
          <X className="size-3.5" />
        </Button>
      </div>
    )
  }

  const phaseLabel =
    phase === 'connecting'
      ? t('butlerVoice.phase.connecting', 'Connecting…')
      : phase === 'speaking'
        ? t('butlerVoice.phase.speaking', 'Secretary speaking')
        : phase === 'tool_pending'
          ? t('butlerVoice.phase.toolPending', 'Checking tools…')
          : phase === 'ending'
            ? t('butlerVoice.phase.ending', 'Wrapping up…')
            : muted
              ? t('butlerVoice.phase.muted', 'Muted')
              : t('butlerVoice.phase.listening', 'Listening')

  const liveCaption =
    phase === 'speaking' && assistantSubtitle
      ? assistantSubtitle
      : userSubtitle || assistantSubtitle

  return (
    <div
      data-testid="butler-voice-call-bar"
      className="shrink-0 border-b border-border bg-card/95 backdrop-blur-sm"
    >
      <div className="flex h-11 items-center gap-2.5 px-3">
        <span className={cn('size-2 shrink-0 rounded-full', phaseDotClass(phase))} />
        <span className="shrink-0 text-xs font-medium text-foreground">{phaseLabel}</span>
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
          {formatElapsed(elapsedSeconds)}
        </span>

        {pendingSpeechCount > 0 ? (
          <span
            data-testid="butler-voice-research-badge"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-workspace-status-review/15 px-2 py-0.5 text-[11px] font-medium text-status-success"
          >
            <Sparkles className="size-3" />
            {t('butlerVoice.bar.researchReady', 'Research ready')}
          </span>
        ) : null}

        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{liveCaption}</span>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant={muted ? 'secondary' : 'ghost'}
            size="icon-xs"
            aria-label={
              muted
                ? t('butlerVoice.bar.unmute', 'Unmute microphone')
                : t('butlerVoice.bar.mute', 'Mute microphone')
            }
            onClick={toggleButlerVoiceMute}
          >
            {muted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
          </Button>

          {phase === 'speaking' ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('butlerVoice.bar.interrupt', 'Interrupt secretary')}
              onClick={interruptButlerVoice}
            >
              <Hand className="size-3.5" />
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="butler-voice-handoff-button"
            aria-label={t('butlerVoice.bar.transferToPhone', 'Transfer call to phone')}
            onClick={() => void handoffDesktopCallToMobile()}
          >
            <Smartphone className="size-3.5" />
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={
              drawerExpanded
                ? t('butlerVoice.bar.collapseDrawer', 'Hide transcript and cards')
                : t('butlerVoice.bar.expandDrawer', 'Show transcript and cards')
            }
            onClick={toggleButlerVoiceDrawer}
          >
            {drawerExpanded ? (
              <ChevronUp className="size-3.5" />
            ) : (
              <ChevronDown className="size-3.5" />
            )}
          </Button>

          <Button
            type="button"
            variant="destructive"
            size="xs"
            aria-label={t('butlerVoice.bar.hangUp', 'Hang up')}
            onClick={() => void hangUpButlerVoiceCall()}
          >
            <PhoneOff className="size-3" />
            {t('butlerVoice.bar.hangUp', 'Hang up')}
          </Button>
        </div>
      </div>

      {drawerExpanded ? <ButlerVoiceDrawer companionCards={companionCards} turns={turns} /> : null}
    </div>
  )
}
