import { useEffect, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { CheckCircle2, ExternalLink, ShieldCheck, X } from 'lucide-react-native'
import {
  OrcaVoiceCall,
  type OemPermissionSettingKey,
  type OemPermissionStatus
} from '../../modules/orca-voice-call/src'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { radii, spacing, type } from '../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'

type GuideRow = {
  key: OemPermissionSettingKey
  title: string
  hint: string
  done?: boolean
}

/**
 * Clean 4-item OnePlus (Android 16) + Huawei (HarmonyOS 4) one-time permission setup guide.
 * Every launcher delegates to native OemPermissionNavigator with ActivityNotFoundException fallback.
 */
export function MobileOemPermissionGuide({
  visible,
  onClose
}: {
  visible: boolean
  onClose: () => void
}): React.JSX.Element | null {
  const t = useMobileTranslation()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)
  const [status, setStatus] = useState<OemPermissionStatus | null>(null)

  useEffect(() => {
    if (!visible || !OrcaVoiceCall) {
      return
    }
    setStatus(OrcaVoiceCall.getOemPermissionStatus())
  }, [visible])

  if (!visible) {
    return null
  }

  const rows: GuideRow[] = [
    {
      key: 'battery_unrestricted',
      title: t('butlerVoice.oem.batteryTitle', '1. Unrestricted battery'),
      hint: t(
        'butlerVoice.oem.batteryHint',
        'Keep incoming voice switchboard reachable while screen is off.'
      ),
      done: status?.batteryUnrestricted
    },
    {
      key: 'autostart_background',
      title: t('butlerVoice.oem.autostartTitle', '2. Allow background launch'),
      hint: t(
        'butlerVoice.oem.autostartHint',
        'Enable auto-launch and background running in OnePlus / Huawei battery settings.'
      )
    },
    {
      key: 'full_screen_intent',
      title: t('butlerVoice.oem.fullScreenTitle', '3. Full-screen incoming call'),
      hint: t(
        'butlerVoice.oem.fullScreenHint',
        'Allow lock-screen incoming call display on Android 14+.'
      ),
      done: status?.fullScreenIntentGranted
    },
    {
      key: 'huawei_background_popup',
      title: t('butlerVoice.oem.huaweiPopupTitle', '4. Background pop-up (Huawei / Honor)'),
      hint: t(
        'butlerVoice.oem.huaweiPopupHint',
        'Allow HarmonyOS lock-screen call cards to surface reliably.'
      )
    }
  ]

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <ShieldCheck size={16} color={colors.accentBlue} />
          <Text style={styles.title}>
            {t('butlerVoice.oem.title', 'OnePlus / Huawei Call Setup')}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('butlerVoice.oem.close', 'Close setup guide')}
          onPress={onClose}
        >
          <X size={16} color={colors.textSecondary} />
        </Pressable>
      </View>

      {rows.map((row) => (
        <Pressable
          key={row.key}
          accessibilityRole="button"
          style={styles.row}
          onPress={() => OrcaVoiceCall?.openOemPermissionSetting(row.key)}
        >
          <View style={styles.rowCopy}>
            <Text style={styles.rowTitle}>{row.title}</Text>
            <Text style={styles.rowHint}>{row.hint}</Text>
          </View>
          {row.done ? (
            <CheckCircle2 size={16} color={colors.statusGreen} />
          ) : (
            <ExternalLink size={15} color={colors.textSecondary} />
          )}
        </Pressable>
      ))}
    </View>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  card: {
    borderRadius: radii.surface,
    backgroundColor: colors.bgPanel,
    borderWidth: 1,
    borderColor: colors.floatingCardBorder,
    padding: spacing.sm,
    gap: spacing.xs
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.xs
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs
  },
  title: {
    ...type.rowSubtitle,
    fontWeight: '600',
    color: colors.textPrimary
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle
  },
  rowCopy: {
    flex: 1
  },
  rowTitle: {
    ...type.meta,
    fontWeight: '600',
    color: colors.textPrimary
  },
  rowHint: {
    ...type.meta,
    color: colors.textSecondary
  }
}))
