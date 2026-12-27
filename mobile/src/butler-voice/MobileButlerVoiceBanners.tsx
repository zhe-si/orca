import { Pressable, Text, View } from 'react-native'
import { Headphones, PhoneIncoming, PhoneOff } from 'lucide-react-native'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { radii, spacing, type } from '../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import {
  answerMobileIncomingCall,
  claimMobileButlerVoiceHandoff,
  declineMobileIncomingCall,
  dismissMobileMissedCallCard,
  startMobileButlerVoiceCall,
  stopTimedHandsFreeStandby
} from './mobile-butler-voice-controller'
import type { MobileButlerVoiceSnapshot } from './mobile-butler-voice-store'
import type { MobileRpcClientLike } from './mobile-butler-voice-ws-handlers'

/** Pre-call & auxiliary floating banners: Switchboard incoming call, desktop handoff, missed call, timed standby. */
export function MobileButlerVoiceBanners({
  voice,
  rpcClient,
  hasCall
}: {
  voice: MobileButlerVoiceSnapshot
  rpcClient: MobileRpcClientLike | null
  hasCall: boolean
}): React.JSX.Element {
  const t = useMobileTranslation()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)

  return (
    <>
      {voice.incomingCall ? (
        <View style={styles.bannerCard}>
          <View style={styles.row}>
            <PhoneIncoming size={16} color={colors.statusGreen} />
            <View style={styles.textWrap}>
              <Text style={styles.title}>{voice.incomingCall.callerDisplayName}</Text>
              <Text style={styles.subtitle} numberOfLines={2}>
                {voice.incomingCall.headline}
              </Text>
            </View>
            {rpcClient ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('butlerVoice.mobile.declineCall', 'Decline call')}
                  style={styles.declineBtn}
                  onPress={() =>
                    void declineMobileIncomingCall(rpcClient, voice.incomingCall!.callId)
                  }
                >
                  <PhoneOff size={14} color={colors.onStatusRed} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('butlerVoice.mobile.answerCall', 'Answer call')}
                  style={styles.answerBtn}
                  onPress={() =>
                    void answerMobileIncomingCall(rpcClient, voice.incomingCall!.callId)
                  }
                >
                  <PhoneIncoming size={14} color={colors.onMergeGreen} />
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      ) : null}

      {voice.pendingHandoff && rpcClient ? (
        <View style={styles.bannerCard}>
          <View style={styles.row}>
            <PhoneIncoming size={15} color={colors.accentBlue} />
            <Text style={styles.subtitle} numberOfLines={1}>
              {t('butlerVoice.mobile.handoffIncoming', 'Desktop voice call ready to continue')}
            </Text>
            <Pressable
              accessibilityRole="button"
              style={styles.chipPrimary}
              onPress={() => void claimMobileButlerVoiceHandoff(rpcClient, voice.pendingHandoff!)}
            >
              <Text style={styles.chipPrimaryText}>
                {t('butlerVoice.mobile.handoffPickup', 'Resume')}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {voice.missedCallCard && !hasCall ? (
        <View style={styles.bannerCard}>
          <View style={styles.row}>
            <View style={styles.textWrap}>
              <Text style={styles.title}>
                {t('butlerVoice.mobile.missedCallTitle', 'Missed secretary call')}
              </Text>
              <Text style={styles.subtitle} numberOfLines={2}>
                {voice.missedCallCard.headline}
              </Text>
            </View>
            {rpcClient ? (
              <Pressable
                accessibilityRole="button"
                style={styles.chipPrimary}
                onPress={() => {
                  const target = voice.missedCallCard!.target
                  dismissMobileMissedCallCard()
                  void startMobileButlerVoiceCall(rpcClient, target)
                }}
              >
                <Text style={styles.chipPrimaryText}>
                  {t('butlerVoice.mobile.callBack', 'Call back')}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              style={styles.chipSecondary}
              onPress={dismissMobileMissedCallCard}
            >
              <Text style={styles.chipSecondaryText}>
                {t('butlerVoice.mobile.dismiss', 'Dismiss')}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {voice.handsFree.active && !hasCall ? (
        <View style={styles.bannerCard}>
          <View style={styles.row}>
            <Headphones size={15} color={colors.statusGreen} />
            <Text style={styles.title}>
              {t('butlerVoice.mobile.handsFreeActive', 'Hands-free standby ({{minutes}}m)', {
                minutes: voice.handsFree.durationMinutes ?? 30
              })}
            </Text>
            <Pressable
              accessibilityRole="button"
              style={styles.chipSecondary}
              onPress={stopTimedHandsFreeStandby}
            >
              <Text style={styles.chipSecondaryText}>
                {t('butlerVoice.mobile.stopStandby', 'Off')}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  bannerCard: {
    borderRadius: radii.surface,
    backgroundColor: colors.bgPanel,
    borderWidth: 1,
    borderColor: colors.floatingCardBorder,
    overflow: 'hidden'
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs
  },
  textWrap: {
    flex: 1,
    minWidth: 0
  },
  title: {
    ...type.meta,
    fontWeight: '600',
    color: colors.textPrimary
  },
  subtitle: {
    flex: 1,
    ...type.meta,
    color: colors.textSecondary
  },
  declineBtn: {
    width: 30,
    height: 30,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.statusRed
  },
  answerBtn: {
    width: 30,
    height: 30,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.mergeGreen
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
