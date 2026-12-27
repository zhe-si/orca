import { Pressable, ScrollView, Text, View } from 'react-native'
import { Headphones, ShieldCheck } from 'lucide-react-native'
import type {
  ButlerVoiceCompanionCard,
  ButlerVoiceTranscriptTurn
} from '../../../src/packages/butler-voice/src'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { radii, spacing, type } from '../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import {
  executeMobileButlerVoiceCardAction,
  setMobileOemGuideOpen,
  startTimedHandsFreeStandby
} from './mobile-butler-voice-controller'

/** Expandable mobile voice drawer: timed hands-free standby, OEM guide shortcut, interactive micro-cards & turns. */
export function MobileButlerVoiceDrawer({
  companionCards,
  turns,
  oemGuideOpen
}: {
  companionCards: ButlerVoiceCompanionCard[]
  turns: ButlerVoiceTranscriptTurn[]
  oemGuideOpen: boolean
}): React.JSX.Element {
  const t = useMobileTranslation()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)

  return (
    <ScrollView style={styles.drawer} contentContainerStyle={styles.drawerContent}>
      <View style={styles.utilityRow}>
        <Pressable
          accessibilityRole="button"
          style={styles.chipSecondary}
          onPress={() => void startTimedHandsFreeStandby(30)}
        >
          <Headphones size={12} color={colors.textPrimary} />
          <Text style={styles.chipSecondaryText}>
            {t('butlerVoice.mobile.standby30', 'Standby 30m')}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          style={styles.chipSecondary}
          onPress={() => void startTimedHandsFreeStandby(60)}
        >
          <Headphones size={12} color={colors.textPrimary} />
          <Text style={styles.chipSecondaryText}>
            {t('butlerVoice.mobile.standby60', 'Standby 60m')}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          style={styles.chipSecondary}
          onPress={() => setMobileOemGuideOpen(!oemGuideOpen)}
        >
          <ShieldCheck size={12} color={colors.textPrimary} />
          <Text style={styles.chipSecondaryText}>
            {t('butlerVoice.mobile.oemSetup', 'Phone setup')}
          </Text>
        </Pressable>
      </View>

      {companionCards.map((card) => (
        <View key={card.id} style={styles.companionCard}>
          <Text style={styles.companionTitle}>{card.title}</Text>
          <Text style={styles.companionSummary}>{card.summary}</Text>
          {card.details ? (
            <Text style={styles.companionDetails} numberOfLines={4}>
              {card.details}
            </Text>
          ) : null}
          {card.actions && card.actions.length > 0 ? (
            <View style={styles.cardActionRow}>
              {card.actions.map((action) => (
                <Pressable
                  key={action.id}
                  accessibilityRole="button"
                  style={action.kind === 'primary' ? styles.chipPrimary : styles.chipSecondary}
                  onPress={() => void executeMobileButlerVoiceCardAction(action)}
                >
                  <Text
                    style={
                      action.kind === 'primary' ? styles.chipPrimaryText : styles.chipSecondaryText
                    }
                  >
                    {action.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
      ))}

      {turns.slice(-4).map((turn) => (
        <Text
          key={`${turn.role}-${turn.timestamp}-${turn.text.slice(0, 16)}`}
          style={styles.turnLine}
        >
          {turn.role === 'user'
            ? t('butlerVoice.mobile.youPrefix', 'You: ')
            : t('butlerVoice.mobile.secretaryPrefix', 'Secretary: ')}
          {turn.role === 'assistant' && turn.playedText !== undefined ? turn.playedText : turn.text}
        </Text>
      ))}
    </ScrollView>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  drawer: {
    maxHeight: 240,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle
  },
  drawerContent: {
    padding: spacing.sm,
    gap: spacing.xs
  },
  utilityRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
    marginBottom: spacing.xs
  },
  cardActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
    marginTop: spacing.xs
  },
  chipPrimary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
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
  },
  companionCard: {
    borderRadius: radii.control,
    backgroundColor: colors.bgBase,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    padding: spacing.xs,
    gap: spacing.xxs
  },
  companionTitle: {
    ...type.meta,
    fontWeight: '600',
    color: colors.textPrimary
  },
  companionSummary: {
    ...type.meta,
    color: colors.textSecondary
  },
  companionDetails: {
    ...type.meta,
    color: colors.textMuted
  },
  turnLine: {
    ...type.meta,
    color: colors.textSecondary
  }
}))
