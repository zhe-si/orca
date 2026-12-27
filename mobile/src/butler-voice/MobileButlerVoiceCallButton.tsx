import { Pressable } from 'react-native'
import { AudioLines, PhoneOff } from 'lucide-react-native'
import { useGlobalSearchParams } from 'expo-router'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { useOptionalRpcClientContext } from '../transport/connection/rpc-client-context-contract'
import {
  COMPOSER_CONTROL_HIT_SLOP,
  composerInputStylesSheet
} from '../components/composer-input/composer-input-styles'
import { useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import {
  hangUpMobileButlerVoiceCall,
  startMobileButlerVoiceCall,
  useMobileButlerVoiceSnapshot
} from './mobile-butler-voice-controller'

/** Compact real-time voice secretary trigger button paired beside the dictation mic on mobile. */
export function MobileButlerVoiceCallButton({
  disabled = false,
  agent
}: {
  disabled?: boolean
  agent?: string | null
}): React.JSX.Element | null {
  const colors = useMobileColors()
  const inputStyles = useThemedStyles(composerInputStylesSheet)
  const t = useMobileTranslation()
  const rpcContext = useOptionalRpcClientContext()
  const { hostId, worktreeId, sessionId } = useGlobalSearchParams<{
    hostId?: string
    worktreeId?: string
    sessionId?: string
  }>()
  const voice = useMobileButlerVoiceSnapshot()

  const client =
    (hostId ? rpcContext?.getExistingClient(hostId) : null) ??
    rpcContext?.getAllClients()[0]?.client ??
    null
  if (!client) {
    return null
  }

  const inCall = voice.phase !== 'idle' && voice.phase !== 'error'
  const label = inCall
    ? t('butlerVoice.mobile.endCall', 'End voice secretary call')
    : t('butlerVoice.mobile.startCall', 'Start voice secretary call')

  const handlePress = (): void => {
    if (inCall) {
      void hangUpMobileButlerVoiceCall()
      return
    }
    void startMobileButlerVoiceCall(client, {
      sessionId: typeof sessionId === 'string' ? sessionId : undefined,
      worktreeId: typeof worktreeId === 'string' ? worktreeId : undefined,
      agent: agent ?? undefined,
      mode: 'structured'
    })
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      testID="mobile-butler-voice-call-button"
      style={({ pressed }) => [inputStyles.controlButton, pressed && inputStyles.pressed]}
      hitSlop={COMPOSER_CONTROL_HIT_SLOP}
      disabled={disabled && !inCall}
      onPress={handlePress}
    >
      {inCall ? (
        <PhoneOff pointerEvents="none" size={18} color={colors.statusRed} strokeWidth={2.2} />
      ) : (
        <AudioLines pointerEvents="none" size={19} color={colors.textSecondary} strokeWidth={2} />
      )}
    </Pressable>
  )
}
