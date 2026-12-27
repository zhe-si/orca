import { AudioLines, PhoneOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { useNativeChatVisualOwner } from '@/lib/agent-session/tab-identity/native-chat-visual-owner'
import {
  hangUpButlerVoiceCall,
  startButlerVoiceCall,
  useButlerVoiceCallStore
} from './butler-voice-store'

/** Lightweight voice-secretary call button rendered beside the single-way dictation mic. */
export function ButlerVoiceCallButton({
  disabled = false,
  agent
}: {
  disabled?: boolean
  agent?: string
}): React.JSX.Element {
  const t = useTranslate()
  const visualOwner = useNativeChatVisualOwner()
  const phase = useButlerVoiceCallStore((s) => s.phase)
  const activeSessionId = useButlerVoiceCallStore((s) => s.target?.sessionId)

  const inCall = phase !== 'idle' && phase !== 'error'
  const isCurrentSessionCall =
    inCall && (!visualOwner?.sessionId || activeSessionId === visualOwner.sessionId)

  const label = isCurrentSessionCall
    ? t('butlerVoice.button.endCall', 'End voice secretary call')
    : t('butlerVoice.button.startCall', 'Talk to voice secretary')

  const handleClick = (): void => {
    if (isCurrentSessionCall) {
      void hangUpButlerVoiceCall()
      return
    }
    const runtimeTarget = visualOwner?.target ?? { kind: 'local' as const }
    void startButlerVoiceCall(runtimeTarget, {
      sessionId: visualOwner?.sessionId,
      worktreeId: visualOwner?.worktreeId,
      agent,
      mode: visualOwner ? 'structured' : 'bridge'
    })
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          data-testid="butler-voice-call-button"
          variant={isCurrentSessionCall ? 'success-chip' : 'chat-ghost'}
          size="icon-sm"
          aria-label={label}
          disabled={disabled && !isCurrentSessionCall}
          onClick={handleClick}
          className="pointer-coarse:size-11"
        >
          {isCurrentSessionCall ? (
            <PhoneOff className="size-4" />
          ) : (
            <AudioLines className="size-4" />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={4}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}
