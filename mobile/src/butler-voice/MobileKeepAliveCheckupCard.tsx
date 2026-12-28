import { useEffect, useRef, useState } from 'react'
import { AppState, Platform, Pressable, Text, View } from 'react-native'
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  ShieldAlert,
  ShieldCheck,
  X
} from 'lucide-react-native'
import {
  OrcaVoiceCall,
  type OemBackgroundStep,
  type OemPermissionStatus
} from '../../modules/orca-voice-call/src'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { radii, spacing, type } from '../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import {
  refreshHostSignalingStatus,
  refreshMobileKeepAliveStatus,
  startMobileSignalingKeepAlive
} from './mobile-butler-voice-controller'
import {
  buildOemGuidanceView,
  createForegroundKeepAliveRefreshController,
  evaluateKeepAliveHealth,
  type ForegroundKeepAliveRefreshController,
  type KeepAliveOemGuidanceView
} from './mobile-keep-alive-health'

type CheckRowProps = {
  title: string
  hint: string
  passed: boolean
  passedLabel: string
  actionLabel: string
  onAction: () => void
}

function KeepAliveCheckRow({
  title,
  hint,
  passed,
  passedLabel,
  actionLabel,
  onAction
}: CheckRowProps): React.JSX.Element {
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)

  return (
    <View style={styles.checkRow}>
      <View
        style={[
          styles.checkDot,
          { backgroundColor: passed ? colors.statusGreen : colors.agentQuestion }
        ]}
      />
      <View style={styles.checkCopy}>
        <Text style={styles.checkTitle}>{title}</Text>
        <Text style={styles.checkHint}>{hint}</Text>
      </View>
      {passed ? (
        <View style={styles.donePill}>
          <CheckCircle2 size={13} color={colors.statusGreen} />
          <Text style={styles.donePillText}>{passedLabel}</Text>
        </View>
      ) : (
        <Pressable accessibilityRole="button" style={styles.actionBtn} onPress={onAction}>
          <Text style={styles.actionBtnText}>{actionLabel}</Text>
        </Pressable>
      )}
    </View>
  )
}

function OemGuidanceSection({
  oemView,
  copiedNotice,
  onOpenStep
}: {
  oemView: KeepAliveOemGuidanceView
  copiedNotice: string | null
  onOpenStep: (step: OemBackgroundStep) => void
}): React.JSX.Element {
  const t = useMobileTranslation()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)

  return (
    <View style={styles.oemBox}>
      <Text style={styles.oemTitle}>
        {t('butlerVoice.keepAlive.oemSectionTitle', 'Device background setup · {{brand}}', {
          brand: oemView.brandLabel
        })}
      </Text>
      <Text style={styles.oemGuide}>{oemView.guideText}</Text>

      {oemView.warningHighlight ? (
        <View style={styles.warningCallout}>
          <AlertTriangle size={14} color={colors.agentQuestionText} />
          <Text style={styles.warningText}>{oemView.warningHighlight}</Text>
        </View>
      ) : null}

      <View style={styles.oemButtonRow}>
        <Pressable
          accessibilityRole="button"
          style={styles.oemBtnPrimary}
          onPress={() => onOpenStep('primary')}
        >
          <Text style={styles.oemBtnPrimaryText}>{oemView.primaryButtonLabel}</Text>
          <ExternalLink size={12} color={colors.textPrimary} />
        </Pressable>
        {oemView.secondaryButtonLabel ? (
          <Pressable
            accessibilityRole="button"
            style={styles.oemBtnSecondary}
            onPress={() => onOpenStep('secondary')}
          >
            <Text style={styles.oemBtnSecondaryText}>{oemView.secondaryButtonLabel}</Text>
            <ExternalLink size={12} color={colors.textSecondary} />
          </Pressable>
        ) : null}
      </View>

      {copiedNotice ? <Text style={styles.copiedNotice}>{copiedNotice}</Text> : null}
    </View>
  )
}

/**
 * Compact Android-only background incoming-call keep-alive health checkup card.
 * Displays objective system checks, 1-tap actions, single-OEM tailored guidance (with HarmonyOS
 * 3-switch trap highlight), and refreshes + triggers immediate signaling reconnect on AppState active.
 */
export function MobileKeepAliveCheckupCard({
  onClose
}: {
  onClose?: () => void
}): React.JSX.Element | null {
  const t = useMobileTranslation()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)
  const [rawStatus, setRawStatus] = useState<OemPermissionStatus | null>(() =>
    Platform.OS === 'android' ? refreshMobileKeepAliveStatus() : null
  )
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null)
  const controllerRef = useRef<ForegroundKeepAliveRefreshController | null>(null)

  useEffect(() => {
    if (Platform.OS !== 'android' || !OrcaVoiceCall) {
      return
    }
    const refreshNow = () => {
      const next = refreshMobileKeepAliveStatus()
      setRawStatus(next)
      return evaluateKeepAliveHealth(next)
    }
    const reconnectNow = () => {
      OrcaVoiceCall?.reconnectSignalingNow?.()
      void refreshHostSignalingStatus()
    }
    const controller = createForegroundKeepAliveRefreshController({
      refreshStatus: refreshNow,
      reconnectSignaling: reconnectNow
    })
    controllerRef.current = controller
    refreshNow()

    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        controller.handleAppActive()
        void startMobileSignalingKeepAlive()
      } else {
        controller.handleAppBackground()
      }
    })
    return () => {
      sub.remove()
      controller.dispose()
      controllerRef.current = null
    }
  }, [])

  if (Platform.OS !== 'android' || !OrcaVoiceCall) {
    return null
  }

  const health = evaluateKeepAliveHealth(rawStatus)
  if (!health) {
    return null
  }

  const oemView = buildOemGuidanceView(health, t)

  const handleRequestBatteryWhitelist = (): void => {
    controllerRef.current?.markBatteryWhitelistRequested()
    setCopiedNotice(null)
    if (OrcaVoiceCall?.requestIgnoreBatteryOptimizations) {
      OrcaVoiceCall.requestIgnoreBatteryOptimizations()
    } else {
      OrcaVoiceCall?.openOemPermissionSetting('battery_unrestricted')
    }
  }

  const handleOpenNotifications = (): void => {
    setCopiedNotice(null)
    if (OrcaVoiceCall?.openNotificationSettings) {
      OrcaVoiceCall.openNotificationSettings()
    } else {
      OrcaVoiceCall?.openOemPermissionSetting('notifications')
    }
  }

  const handleOpenFullScreenIntent = (): void => {
    setCopiedNotice(null)
    if (OrcaVoiceCall?.openFullScreenIntentSettings) {
      OrcaVoiceCall.openFullScreenIntentSettings()
    } else {
      OrcaVoiceCall?.openOemPermissionSetting('full_screen_intent')
    }
  }

  const handleOpenOemStep = (step: OemBackgroundStep): void => {
    const result = OrcaVoiceCall?.openOemBackgroundSettings?.(step)
    if (result?.copiedKeyword) {
      setCopiedNotice(
        t(
          'butlerVoice.keepAlive.copiedKeywordNotice',
          'Copied "{{keyword}}" — paste it into the Settings search bar.',
          { keyword: result.copiedKeyword }
        )
      )
      return
    }
    setCopiedNotice(null)
    if (!result) {
      OrcaVoiceCall?.openOemPermissionSetting(
        step === 'secondary' ? 'autostart_secondary' : 'autostart_background'
      )
    }
  }

  const batteryHint =
    health.brandFamily === 'HARMONY_MAGIC'
      ? t(
          'butlerVoice.keepAlive.batteryHintHarmony',
          'If prompted to disable battery optimization, tap "Turn off / Allow".'
        )
      : t(
          'butlerVoice.keepAlive.batteryHintDefault',
          'Prevents the system from freezing the incoming call channel when the screen is off.'
        )

  return (
    <View style={styles.card} testID="mobile-keep-alive-checkup-card">
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          {health.overallReady ? (
            <ShieldCheck size={16} color={colors.statusGreen} />
          ) : (
            <ShieldAlert size={16} color={colors.agentQuestion} />
          )}
          <View style={styles.headerCopy}>
            <Text style={styles.cardTitle}>
              {t('butlerVoice.keepAlive.cardTitle', 'Background call keep-alive checkup')}
            </Text>
            <Text
              style={[
                styles.statusHeadline,
                { color: health.overallReady ? colors.statusGreen : colors.agentQuestionText }
              ]}
            >
              {health.overallReady
                ? t(
                    'butlerVoice.keepAlive.statusReady',
                    'Background calls ready ({{passed}}/{{total}})',
                    { passed: health.passedCount, total: health.totalCount }
                  )
                : t(
                    'butlerVoice.keepAlive.statusAttention',
                    'Background calls may be missed — 20s setup recommended'
                  )}
            </Text>
          </View>
        </View>
        {onClose ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('butlerVoice.keepAlive.closeGuide', 'Close keep-alive checkup')}
            onPress={onClose}
          >
            <X size={16} color={colors.textSecondary} />
          </Pressable>
        ) : null}
      </View>

      <KeepAliveCheckRow
        title={t('butlerVoice.keepAlive.batteryTitle', 'Battery whitelist')}
        hint={batteryHint}
        passed={health.ignoringBatteryOptimizations}
        passedLabel={t('butlerVoice.keepAlive.batteryReady', 'Allowed')}
        actionLabel={t('butlerVoice.keepAlive.batteryAction', 'Allow now')}
        onAction={handleRequestBatteryWhitelist}
      />

      <KeepAliveCheckRow
        title={t('butlerVoice.keepAlive.notificationsTitle', 'Notification permission')}
        hint={t(
          'butlerVoice.keepAlive.notificationsHint',
          'Required to show the keep-alive status bar and incoming call alerts.'
        )}
        passed={health.notificationsEnabled}
        passedLabel={t('butlerVoice.keepAlive.notificationsReady', 'Enabled')}
        actionLabel={t('butlerVoice.keepAlive.notificationsAction', 'Enable')}
        onAction={handleOpenNotifications}
      />

      {health.requiresFullScreenIntent ? (
        <KeepAliveCheckRow
          title={t('butlerVoice.keepAlive.fullScreenTitle', 'Lock-screen full-screen call')}
          hint={
            health.brandFamily === 'COLOROS'
              ? t(
                  'butlerVoice.keepAlive.fullScreenHintColorOs',
                  'Required on Android 14+ for lock-screen calls. If "Send full-screen notifications" looks already on, toggle it off and back on once to activate.'
                )
              : t(
                  'butlerVoice.keepAlive.fullScreenHint',
                  'Required on Android 14+ so calls can surface directly on the lock screen.'
                )
          }
          passed={health.fullScreenIntentAllowed}
          passedLabel={t('butlerVoice.keepAlive.fullScreenReady', 'Enabled')}
          actionLabel={t('butlerVoice.keepAlive.fullScreenAction', 'Enable')}
          onAction={handleOpenFullScreenIntent}
        />
      ) : null}

      <OemGuidanceSection
        oemView={oemView}
        copiedNotice={copiedNotice}
        onOpenStep={handleOpenOemStep}
      />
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
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.xs,
    paddingBottom: spacing.xxs
  },
  headerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.xs
  },
  headerCopy: {
    flex: 1,
    gap: 2
  },
  cardTitle: {
    ...type.rowSubtitle,
    fontWeight: '600',
    color: colors.textPrimary
  },
  statusHeadline: {
    ...type.meta,
    fontWeight: '600'
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingTop: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle
  },
  checkDot: {
    width: 7,
    height: 7,
    borderRadius: radii.pill
  },
  checkCopy: {
    flex: 1,
    minWidth: 0
  },
  checkTitle: {
    ...type.meta,
    fontWeight: '600',
    color: colors.textPrimary
  },
  checkHint: {
    ...type.meta,
    color: colors.textSecondary
  },
  donePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.xs,
    paddingVertical: 3,
    borderRadius: radii.pill,
    backgroundColor: colors.bgRaised
  },
  donePillText: {
    ...type.badge,
    color: colors.statusGreen
  },
  actionBtn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    borderRadius: radii.control,
    backgroundColor: colors.accentBlue
  },
  actionBtnText: {
    ...type.badge,
    fontWeight: '600',
    color: colors.onAccent
  },
  oemBox: {
    marginTop: spacing.xxs,
    paddingTop: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
    gap: spacing.xs
  },
  oemTitle: {
    ...type.meta,
    fontWeight: '600',
    color: colors.textPrimary
  },
  oemGuide: {
    ...type.meta,
    color: colors.textSecondary
  },
  warningCallout: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.xs,
    padding: spacing.xs,
    borderRadius: radii.control,
    backgroundColor: colors.agentQuestionTint,
    borderWidth: 1,
    borderColor: colors.agentQuestion
  },
  warningText: {
    flex: 1,
    ...type.meta,
    fontWeight: '600',
    color: colors.agentQuestionText
  },
  oemButtonRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs
  },
  oemBtnPrimary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radii.control,
    backgroundColor: colors.bgRaised,
    borderWidth: 1,
    borderColor: colors.floatingCardBorder
  },
  oemBtnPrimaryText: {
    ...type.badge,
    fontWeight: '600',
    color: colors.textPrimary
  },
  oemBtnSecondary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radii.control,
    backgroundColor: colors.bgBase,
    borderWidth: 1,
    borderColor: colors.borderSubtle
  },
  oemBtnSecondaryText: {
    ...type.badge,
    color: colors.textSecondary
  },
  copiedNotice: {
    ...type.badge,
    color: colors.accentBlue
  }
}))
