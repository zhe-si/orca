package expo.modules.orcavoicecall

import android.app.ActivityOptions
import android.app.AppOpsManager
import android.content.pm.ServiceInfo
import androidx.core.app.NotificationCompat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class IncomingCallLockScreenTest {
  @Test
  fun callStyleNotificationSpecEnforcesAndroid16Requirements() {
    val spec = IncomingCallNotificationHelper.buildNotificationSpec(
      callId = "call-101",
      callerName = "  ",
      headline = ""
    )
    assertEquals(IncomingCallNotificationHelper.RING_CHANNEL_ID, spec.channelId)
    assertEquals(41002, spec.notificationId)
    assertEquals("call-101", spec.callId)
    assertEquals("栗子", spec.callerName)
    assertEquals("有重要事项需要你拍板", spec.headline)
    assertTrue(spec.personImportant)
    assertEquals(NotificationCompat.CATEGORY_CALL, spec.category)
    assertEquals(NotificationCompat.PRIORITY_MAX, spec.priority)
    assertEquals(NotificationCompat.VISIBILITY_PUBLIC, spec.visibility)
    assertTrue(spec.ongoing)
    assertFalse(spec.autoCancel)
    assertTrue(spec.highPriorityFullScreen)
  }

  @Test
  fun directLaunchHelperTriggersOnlyWhenOffScreenOrBackgroundAndNotDuplicated() {
    assertTrue(
      IncomingCallNotificationHelper.shouldAttemptDirectActivityLaunch(
        isInteractive = false,
        isAppInForeground = false,
        alreadyLaunchedSameCallId = false
      )
    )
    assertTrue(
      IncomingCallNotificationHelper.shouldAttemptDirectActivityLaunch(
        isInteractive = true,
        isAppInForeground = false,
        alreadyLaunchedSameCallId = false
      )
    )
    assertTrue(
      IncomingCallNotificationHelper.shouldAttemptDirectActivityLaunch(
        isInteractive = false,
        isAppInForeground = true,
        alreadyLaunchedSameCallId = false
      )
    )
    assertFalse(
      IncomingCallNotificationHelper.shouldAttemptDirectActivityLaunch(
        isInteractive = true,
        isAppInForeground = true,
        alreadyLaunchedSameCallId = false
      )
    )
    assertFalse(
      IncomingCallNotificationHelper.shouldAttemptDirectActivityLaunch(
        isInteractive = false,
        isAppInForeground = false,
        alreadyLaunchedSameCallId = true
      )
    )
  }

  @Test
  fun shortWakeLockGuardClampsTimeoutSchedulesAutoReleaseAndIsIdempotent() {
    val acquired = mutableListOf<Pair<Int, Long>>()
    val released = mutableListOf<Int>()
    var scheduledCancelCount = 0
    var scheduledCallback: (() -> Unit)? = null
    var nextId = 1

    val guard = ShortWakeLockGuard<Int>(
      releaseImpl = { token -> released.add(token) },
      scheduleAutoRelease = { _, onExpire ->
        scheduledCallback = onExpire
        ({ scheduledCancelCount++ })
      }
    )

    assertFalse(guard.isHeld())
    assertTrue(
      guard.acquire(30_000L) { timeout ->
        val token = nextId++
        acquired.add(token to timeout)
        token
      }
    )
    assertTrue(guard.isHeld())
    assertEquals(listOf(1 to IncomingCallNotificationHelper.WAKE_LOCK_TIMEOUT_MS), acquired)

    // Re-acquiring for a superseded call cancels prior timer, releases prior lock, and clamps min timeout.
    assertTrue(
      guard.acquire(200L) { timeout ->
        val token = nextId++
        acquired.add(token to timeout)
        token
      }
    )
    assertEquals(listOf(1), released)
    assertEquals(1, scheduledCancelCount)
    assertEquals(1_000L, acquired[1].second)

    // Triggering auto-release callback releases token 2 cleanly.
    scheduledCallback?.invoke()
    assertFalse(guard.isHeld())
    assertEquals(listOf(1, 2), released)
    assertEquals(2, scheduledCancelCount)

    // Explicit release after auto-release is a safe idempotent no-op.
    guard.release()
    assertEquals(listOf(1, 2), released)
  }

  @Test
  fun pendingIntentCreatorBalPolicyNeverSetsSenderModeAndOnlyAttachesOnApi35Plus() {
    for (sdk in listOf(26, 29, 33, 34)) {
      val policy = IncomingCallNotificationHelper.resolvePendingIntentCreatorBalPolicy(sdk)
      assertFalse("API $sdk must not attach creator BAL options", policy.shouldAttachCreatorOptions)
      assertFalse("API $sdk must not set creator mode", policy.setCreatorMode)
      assertFalse("API $sdk must NEVER set sender pendingIntentBackgroundActivityStartMode", policy.setSenderMode)
      assertNull("API $sdk creatorStartMode must be null", policy.creatorStartMode)
      var creatorSetterCalled = false
      val applied = IncomingCallNotificationHelper.applyPendingIntentCreatorBalMode(sdk) {
        creatorSetterCalled = true
        it
      }
      assertNull("API $sdk must return null options", applied)
      assertFalse("API $sdk must not invoke creator setter", creatorSetterCalled)
    }

    for (sdk in listOf(35, 36, 37)) {
      val policy = IncomingCallNotificationHelper.resolvePendingIntentCreatorBalPolicy(sdk)
      assertTrue("API $sdk must attach creator BAL options", policy.shouldAttachCreatorOptions)
      assertTrue("API $sdk must set creator mode", policy.setCreatorMode)
      assertFalse("API $sdk must NEVER set sender pendingIntentBackgroundActivityStartMode", policy.setSenderMode)
      @Suppress("DEPRECATION")
      assertEquals(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED, policy.creatorStartMode)
      var receivedMode: Int? = null
      val applied = IncomingCallNotificationHelper.applyPendingIntentCreatorBalMode(sdk) { mode ->
        receivedMode = mode
        "creator-only-bundle:$mode"
      }
      @Suppress("DEPRECATION")
      assertEquals(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED, receivedMode)
      @Suppress("DEPRECATION")
      assertEquals("creator-only-bundle:${ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED}", applied)
    }
  }

  @Test
  fun createPendingIntentWithFallbackRecoversFromIllegalArgumentException() {
    var optionsCalls = 0
    var fallbackCalls = 0
    var loggedError: Throwable? = null

    // 1. Options path throws Android 15/16 IllegalArgumentException -> automatically falls back to options-less PendingIntent.
    val recovered = IncomingCallNotificationHelper.createPendingIntentWithFallback(
      creatorOptions = "creator-options-bundle",
      createWithOptions = {
        optionsCalls++
        throw IllegalArgumentException(
          "pendingIntentBackgroundActivityStartMode must not be set when creating a PendingIntent"
        )
      },
      createWithoutOptions = {
        fallbackCalls++
        "valid-fallback-pending-intent"
      },
      onOptionsFailure = { err -> loggedError = err }
    )
    assertEquals("valid-fallback-pending-intent", recovered)
    assertEquals(1, optionsCalls)
    assertEquals(1, fallbackCalls)
    assertTrue(loggedError is IllegalArgumentException)

    // 2. Options path succeeds -> does not call fallback.
    var fallbackNotCalled = 0
    val direct = IncomingCallNotificationHelper.createPendingIntentWithFallback(
      creatorOptions = "creator-options-bundle",
      createWithOptions = { "options-pending-intent" },
      createWithoutOptions = {
        fallbackNotCalled++
        "unused-fallback"
      }
    )
    assertEquals("options-pending-intent", direct)
    assertEquals(0, fallbackNotCalled)

    // 3. Null options (API <= 34) -> goes straight to options-less PendingIntent.
    var optionsNotCalled = 0
    val noOptions = IncomingCallNotificationHelper.createPendingIntentWithFallback<String, String>(
      creatorOptions = null,
      createWithOptions = {
        optionsNotCalled++
        "unused-options"
      },
      createWithoutOptions = { "api34-pending-intent" }
    )
    assertEquals("api34-pending-intent", noOptions)
    assertEquals(0, optionsNotCalled)
  }

  @Test
  fun inCallForegroundTypesDegradeToStandbyRemoteMessagingSo41002NeverBecomesZombie() {
    assertEquals(
      listOf(
        ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
      ),
      VoiceCallSignalingService.resolveForegroundTypeCandidates(
        sdkInt = 36,
        inCall = true,
        hasRecordAudio = true
      )
    )
    assertEquals(
      listOf(
        ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
      ),
      VoiceCallSignalingService.resolveForegroundTypeCandidates(
        sdkInt = 36,
        inCall = true,
        hasRecordAudio = false
      )
    )
    assertEquals(
      listOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING),
      VoiceCallSignalingService.resolveForegroundTypeCandidates(
        sdkInt = 36,
        inCall = false,
        hasRecordAudio = true
      )
    )
    assertEquals(
      listOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL, 0),
      VoiceCallSignalingService.resolveForegroundTypeCandidates(
        sdkInt = 29,
        inCall = true,
        hasRecordAudio = true
      )
    )
    assertEquals(
      listOf(0),
      VoiceCallSignalingService.resolveForegroundTypeCandidates(
        sdkInt = 28,
        inCall = true,
        hasRecordAudio = true
      )
    )
  }

  @Test
  fun signalingRefreshPrefersStartServiceWhenAlreadyRunningToProtectApi26To28() {
    assertTrue(
      VoiceCallSignalingService.shouldPreferStartServiceOverForegroundStart(
        hasRunningInstance = true,
        isSignalingRunning = true
      )
    )
    assertFalse(
      VoiceCallSignalingService.shouldPreferStartServiceOverForegroundStart(
        hasRunningInstance = false,
        isSignalingRunning = true
      )
    )
    assertFalse(
      VoiceCallSignalingService.shouldPreferStartServiceOverForegroundStart(
        hasRunningInstance = true,
        isSignalingRunning = false
      )
    )
  }

  @Test
  fun ringingForegroundTypesDegradeSafelyWithAndWithoutManageOwnCalls() {
    val api36WithPerm = VoiceCallSignalingService.resolveRingingForegroundTypeCandidates(
      sdkInt = 36,
      hasManageOwnCalls = true
    )
    assertEquals(
      listOf(
        ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or
          ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
      ),
      api36WithPerm
    )

    val api36NoPerm = VoiceCallSignalingService.resolveRingingForegroundTypeCandidates(
      sdkInt = 36,
      hasManageOwnCalls = false
    )
    assertEquals(
      listOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING),
      api36NoPerm
    )

    val api29WithPerm = VoiceCallSignalingService.resolveRingingForegroundTypeCandidates(
      sdkInt = 29,
      hasManageOwnCalls = true
    )
    assertEquals(listOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL, 0), api29WithPerm)

    val api28 = VoiceCallSignalingService.resolveRingingForegroundTypeCandidates(
      sdkInt = 28,
      hasManageOwnCalls = true
    )
    assertEquals(listOf(0), api28)
  }

  @Test
  fun ringingExitGuardPreventsStaleCallFromCancelingSupersededRing() {
    assertFalse(VoiceCallSignalingService.shouldEndRingingForCallId(null, "call-1"))
    assertTrue(VoiceCallSignalingService.shouldEndRingingForCallId("call-1", "call-1"))
    assertFalse(VoiceCallSignalingService.shouldEndRingingForCallId("call-2", "call-1"))
    assertTrue(VoiceCallSignalingService.shouldEndRingingForCallId("call-2", null))
    assertTrue(VoiceCallSignalingService.shouldEndRingingForCallId("call-2", ""))
  }

  @Test
  fun callNotificationActionGuardRejectsStaleMismatchedAndAnsweredCalls() {
    assertTrue(
      TelecomCallBridge.canAcceptCallNotificationAction(
        activeCallId = "call-1",
        answeringCallId = null,
        answeredCallId = null,
        targetCallId = "call-1"
      )
    )
    assertFalse(
      TelecomCallBridge.canAcceptCallNotificationAction(
        activeCallId = "call-2",
        answeringCallId = null,
        answeredCallId = null,
        targetCallId = "call-1"
      )
    )
    assertFalse(
      TelecomCallBridge.canAcceptCallNotificationAction(
        activeCallId = "call-1",
        answeringCallId = "call-1",
        answeredCallId = null,
        targetCallId = "call-1"
      )
    )
    assertFalse(
      TelecomCallBridge.canAcceptCallNotificationAction(
        activeCallId = "call-1",
        answeringCallId = null,
        answeredCallId = "call-1",
        targetCallId = "call-1"
      )
    )
    assertFalse(
      TelecomCallBridge.canAcceptCallNotificationAction(
        activeCallId = "call-1",
        answeringCallId = null,
        answeredCallId = null,
        targetCallId = "  "
      )
    )
  }

  @Test
  fun colorOsAppOpsModeDefaultReturnsFalseWhileOtherOemsAndAllowedSucceed() {
    // ColorOS 16 false-green trap: canUseFullScreenIntent() == true with AppOps MODE_DEFAULT.
    assertFalse(
      OemPermissionNavigator.evaluateFullScreenIntentAllowed(
        sdkInt = 36,
        canUseFullScreenIntent = true,
        appOpMode = AppOpsManager.MODE_DEFAULT,
        brandFamily = OemBrandFamily.COLOROS
      )
    )
    // ColorOS 16 explicitly toggled off & on -> MODE_ALLOWED -> true.
    assertTrue(
      OemPermissionNavigator.evaluateFullScreenIntentAllowed(
        sdkInt = 36,
        canUseFullScreenIntent = true,
        appOpMode = AppOpsManager.MODE_ALLOWED,
        brandFamily = OemBrandFamily.COLOROS
      )
    )
    // MODE_IGNORED / MODE_ERRORED must return false on every OEM.
    assertFalse(
      OemPermissionNavigator.evaluateFullScreenIntentAllowed(
        sdkInt = 36,
        canUseFullScreenIntent = true,
        appOpMode = AppOpsManager.MODE_IGNORED,
        brandFamily = OemBrandFamily.GENERIC
      )
    )
    assertFalse(
      OemPermissionNavigator.evaluateFullScreenIntentAllowed(
        sdkInt = 36,
        canUseFullScreenIntent = true,
        appOpMode = AppOpsManager.MODE_ERRORED,
        brandFamily = OemBrandFamily.HYPEROS_MIUI
      )
    )
    // Other OEMs with MODE_DEFAULT or unavailable AppOps (SecurityException -> null) fall back to true.
    assertTrue(
      OemPermissionNavigator.evaluateFullScreenIntentAllowed(
        sdkInt = 36,
        canUseFullScreenIntent = true,
        appOpMode = AppOpsManager.MODE_DEFAULT,
        brandFamily = OemBrandFamily.HYPEROS_MIUI
      )
    )
    assertTrue(
      OemPermissionNavigator.evaluateFullScreenIntentAllowed(
        sdkInt = 36,
        canUseFullScreenIntent = true,
        appOpMode = null,
        brandFamily = OemBrandFamily.COLOROS
      )
    )
    // canUseFullScreenIntent() == false always returns false on API 34+.
    assertFalse(
      OemPermissionNavigator.evaluateFullScreenIntentAllowed(
        sdkInt = 36,
        canUseFullScreenIntent = false,
        appOpMode = AppOpsManager.MODE_ALLOWED,
        brandFamily = OemBrandFamily.COLOROS
      )
    )
    // Android 13 and below (API < 34) do not require USE_FULL_SCREEN_INTENT grant.
    assertTrue(
      OemPermissionNavigator.evaluateFullScreenIntentAllowed(
        sdkInt = 29,
        canUseFullScreenIntent = false,
        appOpMode = AppOpsManager.MODE_IGNORED,
        brandFamily = OemBrandFamily.HARMONY_MAGIC
      )
    )
  }

  @Test
  fun validatedEdgeDebounceOnlyFiresOnFalseToTrueTransitionWhileReconnecting() {
    assertTrue(
      VoiceCallSignalingService.shouldReconnectOnValidatedEdge(
        wasValidated = false,
        isValidated = true,
        connectionState = "reconnecting",
        hasCandidates = true
      )
    )
    assertFalse(
      VoiceCallSignalingService.shouldReconnectOnValidatedEdge(
        wasValidated = true,
        isValidated = true,
        connectionState = "reconnecting",
        hasCandidates = true
      )
    )
    assertFalse(
      VoiceCallSignalingService.shouldReconnectOnValidatedEdge(
        wasValidated = false,
        isValidated = true,
        connectionState = "connected",
        hasCandidates = true
      )
    )
  }

  @Test
  fun oemBrandFamilyMapsMajorChineseOemsAccurately() {
    assertEquals(OemBrandFamily.COLOROS, OemPermissionNavigator.resolveBrandFamily("OnePlus", "OnePlus"))
    assertEquals(OemBrandFamily.HARMONY_MAGIC, OemPermissionNavigator.resolveBrandFamily("HUAWEI", "HUAWEI"))
    assertEquals(OemBrandFamily.HYPEROS_MIUI, OemPermissionNavigator.resolveBrandFamily("Xiaomi", "Redmi"))
    assertEquals(OemBrandFamily.ORIGINOS, OemPermissionNavigator.resolveBrandFamily("vivo", "iQOO"))
    assertEquals(OemBrandFamily.GENERIC, OemPermissionNavigator.resolveBrandFamily("Google", "Pixel"))
  }
}
