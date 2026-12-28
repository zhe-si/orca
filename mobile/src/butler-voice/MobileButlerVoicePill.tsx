import { useEffect, useState } from 'react'
import { Platform, Pressable, Text, View } from 'react-native'
import { usePathname, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  ChevronDown,
  ChevronUp,
  Hand,
  Mic,
  MicOff,
  Monitor,
  PhoneOff,
  ShieldAlert,
  Sparkles,
  Volume2,
  X
} from 'lucide-react-native'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { radii, spacing, type } from '../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import { useOptionalRpcClientContext } from '../transport/connection/rpc-client-context-contract'
import {
  allowMobileSpeakerphoneAndResume,
  attachMobileButlerVoiceRpc,
  dismissMobileButlerVoiceError,
  handoffMobileCallToDesktop,
  hangUpMobileButlerVoiceCall,
  interruptMobileButlerVoice,
  setMobileOemGuideOpen,
  toggleMobileButlerVoiceExpanded,
  toggleMobileButlerVoiceMute,
  useMobileButlerVoiceSnapshot
} from './mobile-butler-voice-controller'
import type { MobileButlerVoiceSnapshot } from './mobile-butler-voice-store'
import { MobileButlerVoiceBanners } from './MobileButlerVoiceBanners'
import { MobileButlerVoiceDrawer } from './MobileButlerVoiceDrawer'
import { MobileOemPermissionGuide } from './MobileOemPermissionGuide'
import { evaluateKeepAliveHealth, shouldShowKeepAliveEntryBanner } from './mobile-keep-alive-health'

function MobileActiveVoiceCallCard({
  voice,
  phaseLabel
}: {
  voice: MobileButlerVoiceSnapshot
  phaseLabel: string
}): React.JSX.Element {
  const t = useMobileTranslation()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)

  return (
    <View style={styles.card}>
      {voice.antiSpeakerphonePaused ? (
        <View style={styles.guardBanner}>
          <ShieldAlert size={14} color={colors.accentBlue} />
          <Text style={styles.guardText} numberOfLines={1}>
            {t('butlerVoice.mobile.antiSpeakerphonePaused', 'Paused to prevent speakerphone leak')}
          </Text>
          <Pressable
            accessibilityRole="button"
            style={styles.chipSecondary}
            onPress={allowMobileSpeakerphoneAndResume}
          >
            <Volume2 size={12} color={colors.textPrimary} />
            <Text style={styles.chipSecondaryText}>
              {t('butlerVoice.mobile.allowSpeaker', 'Speaker')}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            style={styles.chipPrimary}
            onPress={() => void hangUpMobileButlerVoiceCall()}
          >
            <Text style={styles.chipPrimaryText}>
              {t('butlerVoice.mobile.continueText', 'Text')}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.pill} testID="mobile-butler-voice-pill">
        <View
          style={[
            styles.dot,
            {
              backgroundColor:
                voice.phase === 'speaking'
                  ? colors.accentBlue
                  : voice.phase === 'listening'
                    ? colors.statusGreen
                    : colors.textMuted
            }
          ]}
        />
        <View style={styles.textWrap}>
          <View style={styles.headerRow}>
            <Text style={styles.phaseText} numberOfLines={1}>
              {phaseLabel}
            </Text>
            {voice.pendingSpeechCount > 0 ? (
              <View style={styles.badge}>
                <Sparkles size={11} color={colors.statusGreen} />
                <Text style={styles.badgeText}>
                  {t('butlerVoice.mobile.researchReady', 'Research ready')}
                </Text>
              </View>
            ) : null}
          </View>
          {voice.subtitle ? (
            <Text style={styles.subtitleText} numberOfLines={1}>
              {voice.subtitle}
            </Text>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            voice.muted
              ? t('butlerVoice.mobile.unmute', 'Unmute')
              : t('butlerVoice.mobile.mute', 'Mute')
          }
          style={styles.iconButton}
          onPress={toggleMobileButlerVoiceMute}
        >
          {voice.muted ? (
            <MicOff size={16} color={colors.statusRed} />
          ) : (
            <Mic size={16} color={colors.textPrimary} />
          )}
        </Pressable>

        {voice.phase === 'speaking' ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('butlerVoice.mobile.interrupt', 'Interrupt')}
            style={styles.iconButton}
            onPress={interruptMobileButlerVoice}
          >
            <Hand size={16} color={colors.textPrimary} />
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('butlerVoice.mobile.transferDesktop', 'Transfer to desktop')}
          style={styles.iconButton}
          onPress={() => void handoffMobileCallToDesktop()}
        >
          <Monitor size={15} color={colors.textSecondary} />
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            voice.expanded
              ? t('butlerVoice.mobile.collapse', 'Collapse cards')
              : t('butlerVoice.mobile.expand', 'Expand cards')
          }
          style={styles.iconButton}
          onPress={toggleMobileButlerVoiceExpanded}
        >
          {voice.expanded ? (
            <ChevronUp size={16} color={colors.textSecondary} />
          ) : (
            <ChevronDown size={16} color={colors.textSecondary} />
          )}
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('butlerVoice.mobile.hangUp', 'Hang up')}
          style={styles.hangUpButton}
          onPress={() => void hangUpMobileButlerVoiceCall()}
        >
          <PhoneOff size={15} color={colors.onStatusRed} />
        </Pressable>
      </View>

      {voice.expanded ? (
        <MobileButlerVoiceDrawer
          companionCards={voice.companionCards}
          turns={voice.turns}
          oemGuideOpen={voice.oemGuideOpen}
        />
      ) : null}
    </View>
  )
}

/** Non-blocking floating voice secretary pill mounted at the mobile root layout. */
export function MobileButlerVoicePill(): React.JSX.Element | null {
  const t = useMobileTranslation()
  const insets = useSafeAreaInsets()
  const voice = useMobileButlerVoiceSnapshot()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)
  const router = useRouter()
  const pathname = usePathname()
  const rpcContext = useOptionalRpcClientContext()
  const [hostVersion, setHostVersion] = useState(0)

  useEffect(() => {
    if (!rpcContext) {
      return
    }
    return rpcContext.subscribeAllHosts(() => {
      setHostVersion((prev) => prev + 1)
    })
  }, [rpcContext])

  const primaryHost = hostVersion >= 0 ? (rpcContext?.getAllClients()[0] ?? null) : null
  const rpcClient = primaryHost?.client ?? null
  const rpcHostId = primaryHost?.hostId ?? null

  useEffect(() => {
    if (!rpcClient) {
      return
    }
    return attachMobileButlerVoiceRpc(rpcClient, rpcHostId)
  }, [rpcClient, rpcHostId])

  const hasCall = voice.phase !== 'idle'
  const keepAliveHealth =
    Platform.OS === 'android' ? evaluateKeepAliveHealth(voice.keepAliveStatus) : null
  const showKeepAliveBanner =
    !hasCall &&
    voice.incomingCall === null &&
    voice.pendingHandoff === null &&
    voice.missedCallCard === null &&
    !voice.oemGuideOpen &&
    pathname !== '/voice-settings' &&
    shouldShowKeepAliveEntryBanner({
      isAndroid: Platform.OS === 'android',
      signalingEnabled: voice.signalingState !== 'idle',
      health: keepAliveHealth,
      dismissed: voice.keepAliveBannerDismissed
    })
  const showAnything =
    hasCall ||
    voice.incomingCall !== null ||
    voice.missedCallCard !== null ||
    voice.pendingHandoff !== null ||
    voice.handsFree.active ||
    voice.oemGuideOpen ||
    showKeepAliveBanner

  if (!showAnything) {
    return null
  }

  const phaseLabel =
    voice.phase === 'connecting'
      ? t('butlerVoice.mobile.connecting', 'Connecting…')
      : voice.phase === 'speaking'
        ? t('butlerVoice.mobile.speaking', 'Speaking')
        : voice.phase === 'tool_pending'
          ? t('butlerVoice.mobile.toolPending', 'Checking…')
          : voice.phase === 'ending'
            ? t('butlerVoice.mobile.ending', 'Wrapping up…')
            : voice.phase === 'error'
              ? t('butlerVoice.mobile.error', 'Voice error')
              : voice.muted
                ? t('butlerVoice.mobile.muted', 'Muted')
                : t('butlerVoice.mobile.listening', 'Listening')

  return (
    <View pointerEvents="box-none" style={[styles.anchor, { top: insets.top + spacing.sm }]}>
      <MobileButlerVoiceBanners
        voice={voice}
        rpcClient={rpcClient}
        hasCall={hasCall}
        keepAlivePromptHealth={showKeepAliveBanner ? keepAliveHealth : null}
        onOpenKeepAliveSettings={() => router.push('/voice-settings')}
      />

      {voice.phase === 'error' ? (
        <View style={[styles.pill, styles.errorPill]}>
          <Text style={styles.errorText} numberOfLines={2}>
            {voice.errorMessage ||
              t('butlerVoice.mobile.errorGeneric', 'Voice secretary connection failed')}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('butlerVoice.mobile.dismissError', 'Dismiss voice error')}
            style={styles.iconButton}
            onPress={dismissMobileButlerVoiceError}
          >
            <X size={16} color={colors.statusRed} />
          </Pressable>
        </View>
      ) : null}

      {hasCall && voice.phase !== 'error' ? (
        <MobileActiveVoiceCallCard voice={voice} phaseLabel={phaseLabel} />
      ) : null}

      <MobileOemPermissionGuide
        visible={voice.oemGuideOpen}
        onClose={() => setMobileOemGuideOpen(false)}
      />
    </View>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  anchor: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    gap: spacing.xs,
    zIndex: 50
  },
  card: {
    borderRadius: radii.surface,
    backgroundColor: colors.bgPanel,
    borderWidth: 1,
    borderColor: colors.floatingCardBorder,
    overflow: 'hidden'
  },
  guardBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.bgRaised
  },
  guardText: {
    flex: 1,
    ...type.badge,
    color: colors.textPrimary
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs
  },
  errorPill: {
    borderRadius: radii.surface,
    backgroundColor: colors.bgPanel,
    borderWidth: 1,
    borderColor: colors.statusRed
  },
  errorText: {
    flex: 1,
    ...type.meta,
    color: colors.statusRed
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: radii.pill
  },
  textWrap: {
    flex: 1,
    minWidth: 0
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs
  },
  phaseText: {
    ...type.meta,
    fontWeight: '600',
    color: colors.textPrimary
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xxs
  },
  badgeText: {
    ...type.badge,
    color: colors.statusGreen
  },
  subtitleText: {
    ...type.meta,
    color: colors.textSecondary
  },
  iconButton: {
    width: 30,
    height: 30,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center'
  },
  hangUpButton: {
    width: 30,
    height: 30,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.statusRed
  },
  chipPrimary: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radii.control,
    backgroundColor: colors.accentBlue
  },
  chipPrimaryText: {
    ...type.badge,
    color: colors.onAccent
  },
  chipSecondary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radii.control,
    backgroundColor: colors.bgRaised,
    borderWidth: 1,
    borderColor: colors.borderSubtle
  },
  chipSecondaryText: {
    ...type.badge,
    color: colors.textPrimary
  }
}))
