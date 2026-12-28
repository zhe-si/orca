import type { OemBrandFamily, OemPermissionStatus } from '../../modules/orca-voice-call/src'
import type { Translate } from '../i18n/mobile-i18n'

export const BATTERY_WHITELIST_RECHECK_DELAY_MS = 550

export type KeepAliveMissingItem = 'battery' | 'notifications' | 'fullScreenIntent'

export type KeepAliveHealthSummary = {
  brandFamily: OemBrandFamily
  ignoringBatteryOptimizations: boolean
  notificationsEnabled: boolean
  fullScreenIntentAllowed: boolean
  requiresFullScreenIntent: boolean
  sdkInt: number
  passedCount: number
  totalCount: number
  overallReady: boolean
  missingItems: KeepAliveMissingItem[]
  canLaunchDirectOemPrimary: boolean
  canLaunchDirectOemSecondary: boolean
}

export type KeepAliveOemGuidanceView = {
  brandFamily: OemBrandFamily
  brandLabel: string
  guideText: string
  warningHighlight: string | null
  primaryButtonLabel: string
  secondaryButtonLabel: string | null
}

/** Normalizes raw native family or Build.MANUFACTURER/BRAND text into one of 5 canonical OEM families. */
export function normalizeOemBrandFamily(
  rawFamily?: string | null,
  manufacturer?: string | null
): OemBrandFamily {
  if (
    rawFamily === 'COLOROS' ||
    rawFamily === 'HARMONY_MAGIC' ||
    rawFamily === 'HYPEROS_MIUI' ||
    rawFamily === 'ORIGINOS' ||
    rawFamily === 'GENERIC'
  ) {
    return rawFamily
  }
  const lower = (manufacturer ?? '').toLowerCase()
  if (
    lower.includes('oneplus') ||
    lower.includes('oppo') ||
    lower.includes('oplus') ||
    lower.includes('realme')
  ) {
    return 'COLOROS'
  }
  if (lower.includes('huawei') || lower.includes('honor')) {
    return 'HARMONY_MAGIC'
  }
  if (lower.includes('xiaomi') || lower.includes('redmi') || lower.includes('poco')) {
    return 'HYPEROS_MIUI'
  }
  if (lower.includes('vivo') || lower.includes('iqoo')) {
    return 'ORIGINOS'
  }
  return 'GENERIC'
}

/** Computes objective Android background incoming-call readiness from native system checks. */
export function evaluateKeepAliveHealth(
  status: Partial<OemPermissionStatus> | null | undefined
): KeepAliveHealthSummary | null {
  if (!status) {
    return null
  }
  const sdkInt =
    typeof status.sdkInt === 'number'
      ? status.sdkInt
      : typeof status.apiLevel === 'number'
        ? status.apiLevel
        : 0
  const requiresFullScreenIntent = sdkInt >= 34
  const ignoringBatteryOptimizations = Boolean(
    status.ignoringBatteryOptimizations ?? status.batteryUnrestricted
  )
  const notificationsEnabled = Boolean(status.notificationsEnabled)
  const fullScreenIntentAllowed = requiresFullScreenIntent
    ? Boolean(status.fullScreenIntentAllowed ?? status.fullScreenIntentGranted)
    : true

  const missingItems: KeepAliveMissingItem[] = []
  if (!ignoringBatteryOptimizations) {
    missingItems.push('battery')
  }
  if (!notificationsEnabled) {
    missingItems.push('notifications')
  }
  if (requiresFullScreenIntent && !fullScreenIntentAllowed) {
    missingItems.push('fullScreenIntent')
  }

  const totalCount = requiresFullScreenIntent ? 3 : 2
  const passedCount = totalCount - missingItems.length
  const brandFamily = normalizeOemBrandFamily(status.oemBrandFamily, status.manufacturer)

  return {
    brandFamily,
    ignoringBatteryOptimizations,
    notificationsEnabled,
    fullScreenIntentAllowed,
    requiresFullScreenIntent,
    sdkInt,
    passedCount,
    totalCount,
    overallReady: missingItems.length === 0,
    missingItems,
    canLaunchDirectOemPrimary: Boolean(status.canLaunchDirectOemPrimary),
    canLaunchDirectOemSecondary: Boolean(status.canLaunchDirectOemSecondary)
  }
}

/** Renders single-device OEM guidance copy tailored strictly to the current phone's ROM family. */
export function buildOemGuidanceView(
  health: Pick<
    KeepAliveHealthSummary,
    'brandFamily' | 'canLaunchDirectOemPrimary' | 'canLaunchDirectOemSecondary'
  >,
  t: Translate
): KeepAliveOemGuidanceView {
  switch (health.brandFamily) {
    case 'COLOROS':
      return {
        brandFamily: 'COLOROS',
        brandLabel: t('butlerVoice.keepAlive.brandColorOs', 'ColorOS (OnePlus / OPPO / realme)'),
        guideText: t(
          'butlerVoice.keepAlive.oemColorOsGuide',
          'Tap below to open Battery / Power management and select "Allow background activity". To keep answering after swipe-away or reboot, also enable "Lizi" in Settings -> Apps -> Auto-launch.'
        ),
        warningHighlight: null,
        primaryButtonLabel: t(
          'butlerVoice.keepAlive.oemColorOsPrimaryBtn',
          'Open battery management'
        ),
        secondaryButtonLabel: t(
          'butlerVoice.keepAlive.oemColorOsSecondaryBtn',
          'Open Auto-launch settings'
        )
      }
    case 'HARMONY_MAGIC':
      return {
        brandFamily: 'HARMONY_MAGIC',
        brandLabel: t('butlerVoice.keepAlive.brandHarmony', 'HarmonyOS / MagicOS (Huawei / Honor)'),
        guideText: t(
          'butlerVoice.keepAlive.oemHarmonyGuide',
          'Open App Launch management and disable "Manage automatically" for "Lizi".'
        ),
        warningHighlight: t(
          'butlerVoice.keepAlive.oemHarmonyWarning',
          'Important: after turning off Auto-manage, all 3 toggles in the manual popup (Auto-launch / Secondary launch / Run in background) default to OFF. Turn all 3 ON before tapping OK.'
        ),
        primaryButtonLabel: t(
          'butlerVoice.keepAlive.oemHarmonyPrimaryBtn',
          'Open App Launch management'
        ),
        secondaryButtonLabel: null
      }
    case 'HYPEROS_MIUI':
      return {
        brandFamily: 'HYPEROS_MIUI',
        brandLabel: t('butlerVoice.keepAlive.brandHyperOs', 'HyperOS / MIUI (Xiaomi / Redmi)'),
        guideText: t(
          'butlerVoice.keepAlive.oemHyperOsGuide',
          'Find "Lizi" in Auto-start management and turn it on.'
        ),
        warningHighlight: null,
        primaryButtonLabel: health.canLaunchDirectOemPrimary
          ? t('butlerVoice.keepAlive.oemHyperOsPrimaryDirectBtn', 'Open Auto-start')
          : t('butlerVoice.keepAlive.oemHyperOsPrimaryFallbackBtn', 'Open App Info'),
        secondaryButtonLabel: null
      }
    case 'ORIGINOS':
      return {
        brandFamily: 'ORIGINOS',
        brandLabel: t('butlerVoice.keepAlive.brandOriginOs', 'OriginOS (vivo / iQOO)'),
        guideText: t(
          'butlerVoice.keepAlive.oemOriginOsGuide',
          'Complete both steps below so OriginOS does not freeze incoming calls in the background.'
        ),
        warningHighlight: null,
        primaryButtonLabel: t(
          'butlerVoice.keepAlive.oemOriginOsPrimaryBtn',
          '1. Allow high background power'
        ),
        secondaryButtonLabel: t(
          'butlerVoice.keepAlive.oemOriginOsSecondaryBtn',
          '2. Enable auto-start'
        )
      }
    case 'GENERIC':
      return {
        brandFamily: 'GENERIC',
        brandLabel: t('butlerVoice.keepAlive.brandGeneric', 'Android'),
        guideText: t(
          'butlerVoice.keepAlive.oemGenericGuide',
          'Open App Info -> Battery and choose "Unrestricted".'
        ),
        warningHighlight: null,
        primaryButtonLabel: t('butlerVoice.keepAlive.oemGenericPrimaryBtn', 'Open App Info'),
        secondaryButtonLabel: null
      }
  }
}

/** Shows the lightweight entry prompt ONLY on Android when keep-alive signaling is active and checks are incomplete. */
export function shouldShowKeepAliveEntryBanner(params: {
  isAndroid: boolean
  signalingEnabled: boolean
  health: KeepAliveHealthSummary | null
  dismissed?: boolean
}): boolean {
  if (!params.isAndroid || !params.signalingEnabled || params.dismissed || !params.health) {
    return false
  }
  return !params.health.overallReady
}

/** One-shot MIUI/HyperOS async whitelist propagation guard: never polls or loops. */
export function shouldScheduleBatteryWhitelistRecheck(
  pendingBatteryWhitelistReturn: boolean,
  ignoringBatteryOptimizations: boolean
): boolean {
  return pendingBatteryWhitelistReturn && !ignoringBatteryOptimizations
}

export type ForegroundKeepAliveRefreshController = {
  markBatteryWhitelistRequested: () => void
  handleAppActive: () => KeepAliveHealthSummary | null
  handleAppBackground: () => void
  dispose: () => void
}

/**
 * Coordinates foreground keep-alive health refreshes, immediate signaling reconnect triggers,
 * and a single deduplicated 550ms follow-up recheck after returning from the battery whitelist dialog.
 */
export function createForegroundKeepAliveRefreshController(options: {
  refreshStatus: () => KeepAliveHealthSummary | null
  reconnectSignaling: () => void
  delayMs?: number
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
}): ForegroundKeepAliveRefreshController {
  const delayMs = options.delayMs ?? BATTERY_WHITELIST_RECHECK_DELAY_MS
  const schedule = options.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const cancel = options.clearTimer ?? ((handle) => clearTimeout(handle))

  let pendingBatteryReturn = false
  let recheckTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const clearPendingTimer = (): void => {
    if (recheckTimer !== null) {
      cancel(recheckTimer)
      recheckTimer = null
    }
  }

  return {
    markBatteryWhitelistRequested: (): void => {
      if (disposed) {
        return
      }
      pendingBatteryReturn = true
    },
    handleAppActive: (): KeepAliveHealthSummary | null => {
      if (disposed) {
        return null
      }
      options.reconnectSignaling()
      const current = options.refreshStatus()
      if (!current) {
        return null
      }
      if (current.ignoringBatteryOptimizations) {
        pendingBatteryReturn = false
        clearPendingTimer()
        return current
      }
      if (
        shouldScheduleBatteryWhitelistRecheck(
          pendingBatteryReturn,
          current.ignoringBatteryOptimizations
        )
      ) {
        // Consume the pending flag and deduplicate any existing timer so this runs at most once per tap.
        pendingBatteryReturn = false
        clearPendingTimer()
        recheckTimer = schedule(() => {
          recheckTimer = null
          if (disposed) {
            return
          }
          const rechecked = options.refreshStatus()
          if (rechecked?.ignoringBatteryOptimizations) {
            options.reconnectSignaling()
          }
        }, delayMs)
      }
      return current
    },
    handleAppBackground: (): void => {
      clearPendingTimer()
    },
    dispose: (): void => {
      disposed = true
      pendingBatteryReturn = false
      clearPendingTimer()
    }
  }
}
