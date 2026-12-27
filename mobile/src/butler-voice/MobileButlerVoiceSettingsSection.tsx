import { useState } from 'react'
import { View } from 'react-native'
import { ListRow } from '../components/list/ListGroup'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { SettingsSection } from '../settings/settings-screen-frame'
import { spacing } from '../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import {
  startMobileSignalingKeepAlive,
  startTimedHandsFreeStandby,
  stopTimedHandsFreeStandby,
  useMobileButlerVoiceSnapshot
} from './mobile-butler-voice-controller'
import { MobileOemPermissionGuide } from './MobileOemPermissionGuide'

/**
 * Always-reachable mobile voice secretary controls mounted in Voice Settings:
 * timed hands-free standby (30m / 60m with real PCM RMS/VAD + ASR wake verification),
 * Android keep-alive signaling activation, and the OnePlus / Huawei 4-item permission guide.
 */
export function MobileButlerVoiceSettingsSection(): React.JSX.Element {
  const t = useMobileTranslation()
  const styles = useThemedStyles(stylesSheet)
  const voice = useMobileButlerVoiceSnapshot()
  const [guideOpen, setGuideOpen] = useState(false)
  const [signalingNotice, setSignalingNotice] = useState<string | null>(null)

  const handleEnableSignaling = (): void => {
    void startMobileSignalingKeepAlive().then((ok) => {
      setSignalingNotice(
        ok
          ? t('butlerVoice.mobile.signalingActive', 'Keep-alive switchboard channel active')
          : t(
              'butlerVoice.mobile.signalingPending',
              'Connect to desktop host on Android to start keep-alive switchboard'
            )
      )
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

      {guideOpen ? (
        <View style={styles.guideWrap}>
          <MobileOemPermissionGuide visible onClose={() => setGuideOpen(false)} />
        </View>
      ) : null}
    </>
  )
}

const stylesSheet = themedStyleSheet(() => ({
  guideWrap: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md
  }
}))
