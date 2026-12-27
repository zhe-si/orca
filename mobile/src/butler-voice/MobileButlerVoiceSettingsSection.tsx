import { useEffect, useState } from 'react'
import { AppState, Text, View } from 'react-native'
import { errorMessage } from '../../../src/shared/errors/error-message'
import { OrcaVoiceCall, type OemPermissionStatus } from '../../modules/orca-voice-call/src'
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
import { MobileOemPermissionGuide } from './MobileOemPermissionGuide'

function MobileKeepAliveChecklistCard({
  oemStatus
}: {
  oemStatus: OemPermissionStatus | null
}): React.JSX.Element {
  const t = useMobileTranslation()
  const styles = useThemedStyles(stylesSheet)

  return (
    <View style={styles.checklistWrap}>
      <View style={styles.checklistCard}>
        <Text style={styles.checklistTitle}>
          {t(
            'butlerVoice.mobile.keepAliveChecklistTitle',
            'OnePlus ColorOS / Huawei HarmonyOS Background Keep-Alive'
          )}
        </Text>
        <Text style={styles.checklistLine}>
          {t(
            'butlerVoice.mobile.keepAliveChecklistOnePlus',
            '• OnePlus ColorOS: set Battery to Unrestricted ({{batteryState}}) AND pull down to Lock the Orca Butler card in Recent Apps so ColorOS never freezes background sockets after 5s.',
            {
              batteryState: oemStatus?.batteryUnrestricted
                ? t('butlerVoice.mobile.checkDone', 'OK')
                : t('butlerVoice.mobile.checkNeeded', 'Action needed')
            }
          )}
        </Text>
        <Text style={styles.checklistLine}>
          {t(
            'butlerVoice.mobile.keepAliveChecklistHuawei',
            '• Huawei HarmonyOS: disable auto-manage in App Launch (enable Auto-launch + Background), allow Battery Unrestricted, and enable Lock-screen / Background pop-ups.'
          )}
        </Text>
      </View>
    </View>
  )
}

/**
 * Always-reachable mobile voice secretary controls mounted in Voice Settings:
 * live keep-alive signaling status capsule, one-tap test incoming call, timed hands-free standby,
 * and OnePlus ColorOS / Huawei HarmonyOS background keep-alive checklist & 4-item permission guide.
 */
export function MobileButlerVoiceSettingsSection(): React.JSX.Element {
  const t = useMobileTranslation()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)
  const voice = useMobileButlerVoiceSnapshot()
  const [guideOpen, setGuideOpen] = useState(false)
  const [testingCall, setTestingCall] = useState(false)
  const [signalingNotice, setSignalingNotice] = useState<string | null>(null)
  const [oemStatus, setOemStatus] = useState<OemPermissionStatus | null>(null)

  useEffect(() => {
    const refreshOem = (): void => {
      if (OrcaVoiceCall) {
        setOemStatus(OrcaVoiceCall.getOemPermissionStatus())
      }
    }
    void refreshHostSignalingStatus()
    refreshOem()
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        refreshOem()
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
        <ListRow
          key="oem-guide"
          title={t('butlerVoice.mobile.oemGuideRow', 'OnePlus / Huawei call permission guide')}
          value={
            guideOpen
              ? t('butlerVoice.mobile.hideGuide', 'Hide')
              : t('butlerVoice.mobile.openGuide', 'Open')
          }
          onPress={() => setGuideOpen((prev) => !prev)}
        />
      </SettingsSection>

      <MobileKeepAliveChecklistCard oemStatus={oemStatus} />

      {guideOpen ? (
        <View style={styles.guideWrap}>
          <MobileOemPermissionGuide visible onClose={() => setGuideOpen(false)} />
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
  checklistWrap: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm
  },
  checklistCard: {
    borderRadius: radii.surface,
    backgroundColor: colors.bgPanel,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    padding: spacing.sm,
    gap: spacing.xs
  },
  checklistTitle: {
    ...type.meta,
    fontWeight: '600',
    color: colors.textPrimary
  },
  checklistLine: {
    ...type.meta,
    color: colors.textSecondary
  },
  guideWrap: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md
  }
}))
