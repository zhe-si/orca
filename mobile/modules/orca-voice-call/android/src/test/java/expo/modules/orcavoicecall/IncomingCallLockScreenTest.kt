package expo.modules.orcavoicecall

import android.app.AppOpsManager
import android.content.pm.ServiceInfo
import androidx.core.app.NotificationCompat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
  fun shortWakeLockGuardClampsTimeoutReleasesPreviousAndIsIdempotent() {
    val acquired = mutableListOf<Pair<Int, Long>>()
    val released = mutableListOf<Int>()
    var nextId = 1

    val guard = ShortWakeLockGuard<Int>(
      acquireImpl = { timeout ->
        val token = nextId++
        acquired.add(token to timeout)
        token
      },
      releaseImpl = { token -> released.add(token) }
    )

    assertFalse(guard.isHeld())
    assertTrue(guard.acquire(30_000L))
    assertTrue(guard.isHeld())
    assertEquals(listOf(1 to IncomingCallNotificationHelper.WAKE_LOCK_TIMEOUT_MS), acquired)

    // Re-acquiring for a superseded call releases the previous lock first and clamps min timeout.
    assertTrue(guard.acquire(200L))
    assertEquals(listOf(1), released)
    assertEquals(1_000L, acquired[1].second)

    // Explicit release frees the current lock and is idempotent on repeated calls.
    guard.release()
    guard.release()
    assertFalse(guard.isHeld())
    assertEquals(listOf(1, 2), released)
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
