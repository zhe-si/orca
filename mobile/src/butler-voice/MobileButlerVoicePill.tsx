import { Pressable, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ChevronDown, ChevronUp, Hand, Mic, MicOff, PhoneOff, X } from 'lucide-react-native'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { radii, spacing, typography } from '../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import {
  dismissMobileButlerVoiceError,
  hangUpMobileButlerVoiceCall,
  interruptMobileButlerVoice,
  toggleMobileButlerVoiceExpanded,
  toggleMobileButlerVoiceMute,
  useMobileButlerVoiceSnapshot
} from './mobile-butler-voice-controller'

/**
 * Non-blocking floating voice secretary capsule mounted at the mobile root layout.
 * Lets the user keep scrolling chat transcripts or tapping approval cards during a live call.
 */
export function MobileButlerVoicePill(): React.JSX.Element | null {
  const voice = useMobileButlerVoiceSnapshot()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)
  const insets = useSafeAreaInsets()
  const t = useMobileTranslation()

  if (voice.phase === 'idle') {
    return null
  }

  const topOffset = insets.top + spacing.sm

  if (voice.phase === 'error') {
    return (
      <View style={[styles.anchor, { top: topOffset }]} pointerEvents="box-none">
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
      </View>
    )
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
            : voice.muted
              ? t('butlerVoice.mobile.muted', 'Muted')
              : t('butlerVoice.mobile.listening', 'Listening')

  return (
    <View style={[styles.anchor, { top: topOffset }]} pointerEvents="box-none">
      <View style={styles.card}>
        <View style={styles.pill} testID="mobile-butler-voice-pill">
          <View
            style={[
              styles.dot,
              {
                backgroundColor:
                  voice.phase === 'speaking'
                    ? colors.accent
                    : voice.phase === 'listening'
                      ? colors.statusGreen
                      : colors.textMuted
              }
            ]}
          />
          <View style={styles.captionBox}>
            <Text style={styles.phaseText} numberOfLines={1}>
              {phaseLabel}
              {voice.pendingSpeechCount > 0
                ? ` · ${t('butlerVoice.mobile.researchReady', 'Research ready')}`
                : ''}
            </Text>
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
            <PhoneOff size={15} color={colors.bgBase} />
          </Pressable>
        </View>

        {voice.expanded ? (
          <ScrollView style={styles.drawer} contentContainerStyle={styles.drawerContent}>
            {voice.companionCards.map((card) => (
              <View key={card.id} style={styles.companionCard}>
                <Text style={styles.companionTitle}>{card.title}</Text>
                <Text style={styles.companionSummary}>{card.summary}</Text>
                {card.details ? (
                  <Text style={styles.companionDetails} numberOfLines={4}>
                    {card.details}
                  </Text>
                ) : null}
              </View>
            ))}
            {voice.turns.slice(-4).map((turn) => (
              <Text
                key={`${turn.role}-${turn.timestamp}-${turn.text.slice(0, 16)}`}
                style={styles.turnLine}
              >
                {turn.role === 'user'
                  ? t('butlerVoice.mobile.youPrefix', 'You: ')
                  : t('butlerVoice.mobile.secretaryPrefix', 'Secretary: ')}
                {turn.role === 'assistant' && turn.playedText !== undefined
                  ? turn.playedText
                  : turn.text}
              </Text>
            ))}
          </ScrollView>
        ) : null}
      </View>
    </View>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  anchor: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    zIndex: 50
  },
  card: {
    borderRadius: radii.lg,
    backgroundColor: colors.bgPanel,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden'
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs
  },
  errorPill: {
    borderRadius: radii.lg,
    backgroundColor: colors.bgPanel,
    borderWidth: 1,
    borderColor: colors.statusRed
  },
  errorText: {
    flex: 1,
    color: colors.statusRed,
    fontSize: typography.metaSize
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4
  },
  captionBox: {
    flex: 1,
    minWidth: 0
  },
  phaseText: {
    color: colors.textPrimary,
    fontSize: typography.metaSize,
    fontWeight: '600'
  },
  subtitleText: {
    color: colors.textSecondary,
    fontSize: typography.metaSize - 1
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
  drawer: {
    maxHeight: 180,
    borderTopWidth: 1,
    borderTopColor: colors.border
  },
  drawerContent: {
    padding: spacing.sm,
    gap: spacing.xs
  },
  companionCard: {
    borderRadius: radii.md,
    backgroundColor: colors.bgBase,
    padding: spacing.xs,
    gap: 2
  },
  companionTitle: {
    color: colors.textPrimary,
    fontSize: typography.metaSize,
    fontWeight: '600'
  },
  companionSummary: {
    color: colors.textSecondary,
    fontSize: typography.metaSize - 1
  },
  companionDetails: {
    color: colors.textMuted,
    fontSize: typography.metaSize - 1
  },
  turnLine: {
    color: colors.textSecondary,
    fontSize: typography.metaSize - 1
  }
}))
