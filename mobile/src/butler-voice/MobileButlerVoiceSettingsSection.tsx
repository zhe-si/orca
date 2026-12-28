import { useEffect, useState } from 'react'
import { AppState, Platform, Text, View } from 'react-native'
import { errorMessage } from '../../../src/shared/errors/error-message'
import { ListRow } from '../components/list/ListGroup'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { SettingsSection } from '../settings/settings-screen-frame'
import { radii, spacing, type } from '../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import {
  refreshHostSignalingStatus,
  startMobileSignalingKeepAlive,
  startTimedHandsFreeStandby,
  stopTimedHandsFreeStandby,
  testMobileIncomingCall,
  useMobileButlerVoiceSnapshot
} from './mobile-butler-voice-controller'
import { extractSignalingHostLabel } from './mobile-butler-voice-signaling'
import { MobileKeepAliveCheckupCard } from './MobileKeepAliveCheckupCard'

/**
 * Always-reachable mobile voice secretary controls mounted in Voice Settings:
 * live keep-alive signaling status capsule, one-tap test incoming call, timed hands-free standby,
 * and the Android background keep-alive checkup & single-OEM guided setup card.
 */
export function MobileButlerVoiceSettingsSection(): React.JSX.Element {
  const t = useMobileTranslation()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)
  const voice = useMobileButlerVoiceSnapshot()
  const [testingCall, setTestingCall] = useState(false)
  const [signalingNotice, setSignalingNotice] = useState<string | null>(null)

  useEffect(() => {
    void refreshHostSignalingStatus()
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void refreshHostSignalingStatus()
      }
    })
    return () => {
      sub.remove()
    }
  }, [])

  const hostSignalingCount = voice.hostSignalingStatus?.signalingClientCount ?? 0
  const nativeConnected = voice.signalingState === 'connected'
  const hostLabel = extractSignalingHostLabel(voice.signalingUrl)

  const statusPillLabel = nativeConnected
    ? t('butlerVoice.mobile.signalingPillConnected', 'Online · {{count}} phone(s)', {
        count: Math.max(1, hostSignalingCount)
      })
    : voice.signalingState === 'connecting' || voice.signalingState === 'reconnecting'
      ? t('butlerVoice.mobile.signalingPillReconnecting', 'Reconnecting…')
      : hostSignalingCount > 0
        ? t('butlerVoice.mobile.signalingPillHostCount', 'This phone offline (host: {{count}})', {
            count: hostSignalingCount
          })
        : t('butlerVoice.mobile.signalingPillOffline', 'Offline (0)')

  const statusSubtitle = voice.signalingError
    ? voice.signalingError
    : nativeConnected && hostLabel
      ? t('butlerVoice.mobile.signalingConnectedHost', 'Connected to host ({{host}})', {
          host: hostLabel
        })
      : t(
          'butlerVoice.mobile.signalingStatusHint',
          'System foreground service keeps incoming calls reachable while app is in background.'
        )

  const handleEnableSignaling = (): void => {
    void startMobileSignalingKeepAlive().then((ok) => {
      void refreshHostSignalingStatus()
      setSignalingNotice(
        ok
          ? t(
              'butlerVoice.mobile.signalingReconnectingTriggered',
              'Reconnecting keep-alive incoming call channel…'
            )
          : t(
              'butlerVoice.mobile.signalingPending',
              'Connect to desktop host on Android to start keep-alive switchboard'
            )
      )
    })
  }

  const handleTestIncomingCall = (): void => {
    if (testingCall) {
      return
    }
    setTestingCall(true)
    void testMobileIncomingCall()
      .then((receipt) => {
        void refreshHostSignalingStatus()
        if (!receipt.ok) {
          setSignalingNotice(
            receipt.error ||
              t(
                'butlerVoice.mobile.testCallFailed',
                'No connected phone signaling channel available to ring.'
              )
          )
        } else if (receipt.status === 'injected') {
          setSignalingNotice(
            t(
              'butlerVoice.mobile.testCallInjected',
              'You are already on a call; test notice was injected into the active conversation.'
            )
          )
        } else if (receipt.warning) {
          setSignalingNotice(receipt.warning)
        } else {
          setSignalingNotice(
            t(
              'butlerVoice.mobile.testCallRinging',
              'Test call sent to {{count}} connected phone(s).',
              { count: Math.max(receipt.signalingClientCount, receipt.rpcSubscriberCount) }
            )
          )
        }
      })
      .catch((error: unknown) => {
        setSignalingNotice(errorMessage(error))
      })
      .finally(() => {
        setTestingCall(false)
      })
  }

  return (
    <>
      <SettingsSection
        title={t('butlerVoice.mobile.settingsSectionTitle', 'Voice Secretary & Switchboard')}
        footer={
          signalingNotice ??
          t(
            'butlerVoice.mobile.settingsSectionFooter',
            'Timed standby uses on-device energy gating and releases the mic automatically on expiry or headset removal.'
          )
        }
      >
        <ListRow
          key="signaling-status"
          title={t('butlerVoice.mobile.signalingStatusRow', 'Keep-alive signaling channel')}
          subtitle={statusSubtitle}
          accessory={
            <View
              style={[
                styles.statusPill,
                { borderColor: nativeConnected ? colors.statusGreen : colors.borderSubtle }
              ]}
            >
              <View
                style={[
                  styles.statusDot,
                  { backgroundColor: nativeConnected ? colors.statusGreen : colors.textMuted }
                ]}
              />
              <Text style={styles.statusPillText}>{statusPillLabel}</Text>
            </View>
          }
          onPress={handleEnableSignaling}
        />
        <ListRow
          key="test-incoming-call"
          title={t('butlerVoice.mobile.testCallRow', 'Test phone incoming call now')}
          subtitle={t(
            'butlerVoice.mobile.testCallHint',
            'Rings immediately bypassing DND to verify real lock-screen & headset ringing.'
          )}
          value={
            testingCall
              ? t('butlerVoice.mobile.testCallSending', 'Dialing…')
              : t('butlerVoice.mobile.testCallAction', 'Ring now')
          }
          onPress={handleTestIncomingCall}
        />
        <ListRow
          key="standby-30"
          title={t('butlerVoice.mobile.standby30Row', 'Hands-free standby (30 min)')}
          value={
            voice.handsFree.active && voice.handsFree.durationMinutes === 30
              ? t('butlerVoice.mobile.standbyRunning', 'Active')
              : undefined
          }
          onPress={() => {
            if (voice.handsFree.active && voice.handsFree.durationMinutes === 30) {
              stopTimedHandsFreeStandby()
            } else {
              void startTimedHandsFreeStandby(30)
            }
          }}
        />
        <ListRow
          key="standby-60"
          title={t('butlerVoice.mobile.standby60Row', 'Hands-free standby (60 min)')}
          value={
            voice.handsFree.active && voice.handsFree.durationMinutes === 60
              ? t('butlerVoice.mobile.standbyRunning', 'Active')
              : undefined
          }
          onPress={() => {
            if (voice.handsFree.active && voice.handsFree.durationMinutes === 60) {
              stopTimedHandsFreeStandby()
            } else {
              void startTimedHandsFreeStandby(60)
            }
          }}
        />
        <ListRow
          key="signaling-keepalive"
          title={t('butlerVoice.mobile.signalingRow', 'Reconnect incoming call channel')}
          onPress={handleEnableSignaling}
        />
      </SettingsSection>

      {Platform.OS === 'android' ? (
        <View style={styles.checkupWrap}>
          <MobileKeepAliveCheckupCard />
        </View>
      ) : null}
    </>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radii.pill,
    borderWidth: 1,
    backgroundColor: colors.bgRaised
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: radii.pill
  },
  statusPillText: {
    ...type.badge,
    color: colors.textPrimary
  },
  checkupWrap: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md
  }
}))
