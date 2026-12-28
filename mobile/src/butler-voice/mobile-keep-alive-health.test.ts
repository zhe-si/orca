import { describe, expect, it, vi } from 'vitest'
import zhLocale from '../i18n/locales/zh.json'
import enLocale from '../i18n/locales/en.json'
import type { Translate } from '../i18n/mobile-i18n'
import {
  BATTERY_WHITELIST_RECHECK_DELAY_MS,
  buildOemGuidanceView,
  createForegroundKeepAliveRefreshController,
  evaluateKeepAliveHealth,
  normalizeOemBrandFamily,
  shouldScheduleBatteryWhitelistRecheck,
  shouldShowKeepAliveEntryBanner
} from './mobile-keep-alive-health'

function createCatalogTranslator(catalog: Record<string, unknown>): Translate {
  return (key, fallback, options) => {
    const parts = key.split('.')
    let cursor: unknown = catalog
    for (const part of parts) {
      if (cursor && typeof cursor === 'object' && !Array.isArray(cursor)) {
        const matched = Object.entries(cursor).find(([entryKey]) => entryKey === part)
        cursor = matched ? matched[1] : undefined
      } else {
        cursor = undefined
        break
      }
    }
    let text = typeof cursor === 'string' ? cursor : fallback
    if (options && typeof options === 'object') {
      for (const [k, v] of Object.entries(options)) {
        text = text.replaceAll(`{{${k}}}`, String(v))
      }
    }
    return text
  }
}

describe('mobile-keep-alive-health OEM mapping & guidance', () => {
  const tZh = createCatalogTranslator(zhLocale)
  const tEn = createCatalogTranslator(enLocale)

  it('maps all four major Chinese OEM families and generic Android accurately', () => {
    expect(normalizeOemBrandFamily(undefined, 'OnePlus')).toBe('COLOROS')
    expect(normalizeOemBrandFamily(undefined, 'OPPO')).toBe('COLOROS')
    expect(normalizeOemBrandFamily(undefined, 'realme')).toBe('COLOROS')
    expect(normalizeOemBrandFamily(undefined, 'HUAWEI')).toBe('HARMONY_MAGIC')
    expect(normalizeOemBrandFamily(undefined, 'HONOR')).toBe('HARMONY_MAGIC')
    expect(normalizeOemBrandFamily(undefined, 'Xiaomi')).toBe('HYPEROS_MIUI')
    expect(normalizeOemBrandFamily(undefined, 'Redmi')).toBe('HYPEROS_MIUI')
    expect(normalizeOemBrandFamily(undefined, 'POCO')).toBe('HYPEROS_MIUI')
    expect(normalizeOemBrandFamily(undefined, 'vivo')).toBe('ORIGINOS')
    expect(normalizeOemBrandFamily(undefined, 'iQOO')).toBe('ORIGINOS')
    expect(normalizeOemBrandFamily(undefined, 'Google')).toBe('GENERIC')
    // Explicit native brand family wins over raw manufacturer text.
    expect(normalizeOemBrandFamily('HARMONY_MAGIC', 'unknown')).toBe('HARMONY_MAGIC')
  })

  it('produces exact ColorOS, HarmonyOS 3-switch warning, HyperOS, OriginOS 2-step, and Generic copy', () => {
    const colorOs = buildOemGuidanceView(
      {
        brandFamily: 'COLOROS',
        canLaunchDirectOemPrimary: false,
        canLaunchDirectOemSecondary: false
      },
      tZh
    )
    expect(colorOs.guideText).toContain('完全允许后台行为')
    expect(colorOs.guideText).toContain('设置 → 应用 → 自启动管理')
    expect(colorOs.guideText).toContain('栗子')
    expect(colorOs.warningHighlight).toBeNull()
    expect(colorOs.secondaryButtonLabel).toBeTruthy()
    expect(zhLocale.butlerVoice.keepAlive.fullScreenHintColorOs).toContain('先关掉再重新打开')
    expect(enLocale.butlerVoice.keepAlive.fullScreenHintColorOs).toContain(
      'toggle it off and back on'
    )

    const harmony = buildOemGuidanceView(
      {
        brandFamily: 'HARMONY_MAGIC',
        canLaunchDirectOemPrimary: false,
        canLaunchDirectOemSecondary: false
      },
      tZh
    )
    expect(harmony.guideText).toContain('栗子')
    expect(harmony.warningHighlight).toContain('允许自启动')
    expect(harmony.warningHighlight).toContain('允许关联启动')
    expect(harmony.warningHighlight).toContain('允许后台活动')
    expect(harmony.warningHighlight).toContain('默认全为关闭')
    expect(harmony.secondaryButtonLabel).toBeNull()
    expect(zhLocale.butlerVoice.keepAlive.batteryHintHarmony).toContain('关闭 / 允许')

    const hyperOsDirect = buildOemGuidanceView(
      {
        brandFamily: 'HYPEROS_MIUI',
        canLaunchDirectOemPrimary: true,
        canLaunchDirectOemSecondary: false
      },
      tZh
    )
    expect(hyperOsDirect.guideText).toContain('自启动')
    expect(hyperOsDirect.guideText).toContain('栗子')
    expect(hyperOsDirect.guideText).not.toContain('省电策略')
    expect(hyperOsDirect.primaryButtonLabel).toBe('前往自启动管理')
    expect(hyperOsDirect.secondaryButtonLabel).toBeNull()

    const hyperOsFallback = buildOemGuidanceView(
      {
        brandFamily: 'HYPEROS_MIUI',
        canLaunchDirectOemPrimary: false,
        canLaunchDirectOemSecondary: false
      },
      tZh
    )
    expect(hyperOsFallback.primaryButtonLabel).toBe('打开应用详情')

    const originOs = buildOemGuidanceView(
      {
        brandFamily: 'ORIGINOS',
        canLaunchDirectOemPrimary: true,
        canLaunchDirectOemSecondary: true
      },
      tZh
    )
    expect(originOs.primaryButtonLabel).toBe('1. 允许后台高耗电')
    expect(originOs.secondaryButtonLabel).toBe('2. 开启自启动')

    const generic = buildOemGuidanceView(
      {
        brandFamily: 'GENERIC',
        canLaunchDirectOemPrimary: false,
        canLaunchDirectOemSecondary: false
      },
      tEn
    )
    expect(generic.guideText).toContain('Unrestricted')
    expect(generic.secondaryButtonLabel).toBeNull()
  })
})

describe('mobile-keep-alive-health overall health & banner visibility', () => {
  it('computes 3 checks on Android 14+ (API 34+) and 2 checks on Android 13 and below', () => {
    const api36Partial = evaluateKeepAliveHealth({
      ignoringBatteryOptimizations: false,
      notificationsEnabled: true,
      fullScreenIntentAllowed: false,
      oemBrandFamily: 'COLOROS',
      manufacturer: 'OnePlus',
      model: 'PJZ110',
      sdkInt: 36,
      canLaunchDirectOemPrimary: false,
      canLaunchDirectOemSecondary: false
    })
    expect(api36Partial).not.toBeNull()
    expect(api36Partial!.requiresFullScreenIntent).toBe(true)
    expect(api36Partial!.totalCount).toBe(3)
    expect(api36Partial!.passedCount).toBe(1)
    expect(api36Partial!.overallReady).toBe(false)
    expect(api36Partial!.missingItems).toEqual(['battery', 'fullScreenIntent'])

    const api36Ready = evaluateKeepAliveHealth({
      ignoringBatteryOptimizations: true,
      notificationsEnabled: true,
      fullScreenIntentAllowed: true,
      oemBrandFamily: 'COLOROS',
      manufacturer: 'OnePlus',
      sdkInt: 36
    })
    expect(api36Ready!.overallReady).toBe(true)
    expect(api36Ready!.passedCount).toBe(3)
    expect(api36Ready!.missingItems).toEqual([])

    // API 29 (HarmonyOS 4 / Android 10): fullScreenIntent is not required and defaults to allowed.
    const api29Ready = evaluateKeepAliveHealth({
      ignoringBatteryOptimizations: true,
      notificationsEnabled: true,
      fullScreenIntentAllowed: false,
      oemBrandFamily: 'HARMONY_MAGIC',
      manufacturer: 'HUAWEI',
      sdkInt: 29
    })
    expect(api29Ready!.requiresFullScreenIntent).toBe(false)
    expect(api29Ready!.totalCount).toBe(2)
    expect(api29Ready!.passedCount).toBe(2)
    expect(api29Ready!.overallReady).toBe(true)
  })

  it('shows the lightweight entry banner only on Android when signaling is enabled and health is incomplete', () => {
    const incomplete = evaluateKeepAliveHealth({
      ignoringBatteryOptimizations: false,
      notificationsEnabled: true,
      fullScreenIntentAllowed: true,
      sdkInt: 35,
      oemBrandFamily: 'COLOROS'
    })
    const ready = evaluateKeepAliveHealth({
      ignoringBatteryOptimizations: true,
      notificationsEnabled: true,
      fullScreenIntentAllowed: true,
      sdkInt: 35,
      oemBrandFamily: 'COLOROS'
    })

    expect(
      shouldShowKeepAliveEntryBanner({
        isAndroid: true,
        signalingEnabled: true,
        health: incomplete
      })
    ).toBe(true)
    expect(
      shouldShowKeepAliveEntryBanner({
        isAndroid: false,
        signalingEnabled: true,
        health: incomplete
      })
    ).toBe(false)
    expect(
      shouldShowKeepAliveEntryBanner({
        isAndroid: true,
        signalingEnabled: false,
        health: incomplete
      })
    ).toBe(false)
    expect(
      shouldShowKeepAliveEntryBanner({
        isAndroid: true,
        signalingEnabled: true,
        health: ready
      })
    ).toBe(false)
    expect(
      shouldShowKeepAliveEntryBanner({
        isAndroid: true,
        signalingEnabled: true,
        health: incomplete,
        dismissed: true
      })
    ).toBe(false)
  })
})

describe('createForegroundKeepAliveRefreshController one-shot 550ms recheck & cleanup', () => {
  it('triggers immediate refresh + reconnect and runs one single 550ms follow-up after battery whitelist return', () => {
    expect(shouldScheduleBatteryWhitelistRecheck(true, false)).toBe(true)
    expect(shouldScheduleBatteryWhitelistRecheck(true, true)).toBe(false)
    expect(shouldScheduleBatteryWhitelistRecheck(false, false)).toBe(false)

    vi.useFakeTimers()
    try {
      let batteryAllowed = false
      const refreshStatus = vi.fn(() =>
        evaluateKeepAliveHealth({
          ignoringBatteryOptimizations: batteryAllowed,
          notificationsEnabled: true,
          fullScreenIntentAllowed: true,
          sdkInt: 35,
          oemBrandFamily: 'HYPEROS_MIUI'
        })
      )
      const reconnectSignaling = vi.fn()

      const controller = createForegroundKeepAliveRefreshController({
        refreshStatus,
        reconnectSignaling
      })

      // Without tapping battery whitelist button: immediate refresh only, zero delayed timer.
      controller.handleAppActive()
      expect(refreshStatus).toHaveBeenCalledTimes(1)
      expect(reconnectSignaling).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(BATTERY_WHITELIST_RECHECK_DELAY_MS + 100)
      expect(refreshStatus).toHaveBeenCalledTimes(1)

      // After tapping battery whitelist button (which transitions AppState to background),
      // returning active schedules one 550ms follow-up as MIUI finishes async propagation.
      controller.markBatteryWhitelistRequested()
      controller.handleAppBackground()
      controller.handleAppActive()
      // Back-to-back active event before 550ms must NOT schedule a second duplicate timer.
      controller.handleAppActive()
      expect(refreshStatus).toHaveBeenCalledTimes(3)
      expect(reconnectSignaling).toHaveBeenCalledTimes(3)

      batteryAllowed = true
      vi.advanceTimersByTime(BATTERY_WHITELIST_RECHECK_DELAY_MS)
      expect(refreshStatus).toHaveBeenCalledTimes(4)
      expect(reconnectSignaling).toHaveBeenCalledTimes(4)

      // No further polling after the single follow-up recheck.
      vi.advanceTimersByTime(5_000)
      expect(refreshStatus).toHaveBeenCalledTimes(4)

      controller.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels the pending 550ms delayed recheck immediately when backgrounded again', () => {
    vi.useFakeTimers()
    try {
      const refreshStatus = vi.fn(() =>
        evaluateKeepAliveHealth({
          ignoringBatteryOptimizations: false,
          notificationsEnabled: true,
          fullScreenIntentAllowed: true,
          sdkInt: 35,
          oemBrandFamily: 'HYPEROS_MIUI'
        })
      )
      const reconnectSignaling = vi.fn()
      const controller = createForegroundKeepAliveRefreshController({
        refreshStatus,
        reconnectSignaling
      })

      controller.markBatteryWhitelistRequested()
      controller.handleAppBackground()
      controller.handleAppActive()
      expect(refreshStatus).toHaveBeenCalledTimes(1)
      expect(reconnectSignaling).toHaveBeenCalledTimes(1)

      // User backgrounds the app again before 550ms elapses: timer must be cleared immediately.
      vi.advanceTimersByTime(200)
      controller.handleAppBackground()
      vi.advanceTimersByTime(BATTERY_WHITELIST_RECHECK_DELAY_MS * 2)
      expect(refreshStatus).toHaveBeenCalledTimes(1)
      expect(reconnectSignaling).toHaveBeenCalledTimes(1)

      controller.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels any pending 550ms recheck cleanly on dispose', () => {
    vi.useFakeTimers()
    try {
      const refreshStatus = vi.fn(() =>
        evaluateKeepAliveHealth({
          ignoringBatteryOptimizations: false,
          notificationsEnabled: true,
          fullScreenIntentAllowed: true,
          sdkInt: 35,
          oemBrandFamily: 'HYPEROS_MIUI'
        })
      )
      const reconnectSignaling = vi.fn()
      const controller = createForegroundKeepAliveRefreshController({
        refreshStatus,
        reconnectSignaling
      })

      controller.markBatteryWhitelistRequested()
      controller.handleAppActive()
      expect(refreshStatus).toHaveBeenCalledTimes(1)

      controller.dispose()
      vi.advanceTimersByTime(BATTERY_WHITELIST_RECHECK_DELAY_MS * 2)
      expect(refreshStatus).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
