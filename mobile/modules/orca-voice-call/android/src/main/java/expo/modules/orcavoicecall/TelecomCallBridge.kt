package expo.modules.orcavoicecall

import android.app.NotificationManager
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.telecom.DisconnectCause
import android.util.Log
import androidx.core.telecom.CallAttributesCompat
import androidx.core.telecom.CallControlScope
import androidx.core.telecom.CallsManager
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Jetpack androidx.core:core-telecom (CAPABILITY_SELF_MANAGED) incoming call bridge
 * paired with FullScreenIntent lock-screen backup for OnePlus (Android 16) + Huawei (HarmonyOS 4).
 * Drives Bluetooth HFP ring, headset double-tap onAnswer / onDisconnect, and 25s no-answer timeout.
 */
class TelecomCallBridge(
  private val context: Context,
  val routeGuard: AudioRouteGuard
) {
  companion object {
    private const val TAG = "OrcaTelecomBridge"

    @Volatile
    private var sharedInstance: TelecomCallBridge? = null

    fun peekSharedInstance(): TelecomCallBridge? = sharedInstance

    fun clearSharedInstance(expected: TelecomCallBridge?) {
      if (expected == null || sharedInstance === expected) {
        sharedInstance = null
      }
    }

    /** Validates CallStyle notification button clicks so stale/superseded clicks never disrupt active calls. */
    internal fun canAcceptCallNotificationAction(
      activeCallId: String?,
      answeringCallId: String?,
      answeredCallId: String?,
      targetCallId: String?
    ): Boolean {
      if (targetCallId.isNullOrBlank()) {
        return false
      }
      return activeCallId == targetCallId &&
        answeringCallId != targetCallId &&
        answeredCallId != targetCallId
    }

    fun isCallStillRinging(callId: String): Boolean {
      val existing = sharedInstance ?: return false
      return existing.isRingingCall(callId)
    }

    /** Routes signaling-service incoming calls via CallStyle PHONE_CALL FGS + WakeLock + Telecom. */
    fun presentFromSignaling(
      context: Context,
      callId: String,
      callerName: String,
      headline: String,
      ringTimeoutMs: Long,
      onPromoteRingingForeground: (() -> Boolean)? = null
    ): Boolean {
      val existing = sharedInstance
      if (existing != null) {
        return existing.presentIncomingCall(
          callId,
          callerName,
          headline,
          ringTimeoutMs,
          onPromoteRingingForeground
        )
      }
      val appCtx = context.applicationContext
      val guard = AudioRouteGuard(
        context = appCtx,
        onAntiSpeakerphoneTriggered = { reason, deviceName ->
          VoiceCallEventHub.emit(
            "onAudioRouteGuarded",
            mapOf("reason" to reason, "deviceName" to deviceName, "paused" to true)
          )
        },
        onRouteChanged = { hasHeadset, deviceName ->
          VoiceCallEventHub.emit(
            "onAudioRouteChanged",
            mapOf("hasHeadset" to hasHeadset, "deviceName" to deviceName)
          )
        }
      ).also { it.start() }
      val created = TelecomCallBridge(appCtx, guard)
      sharedInstance = created
      return created.presentIncomingCall(
        callId,
        callerName,
        headline,
        ringTimeoutMs,
        onPromoteRingingForeground
      )
    }

    /** Handles Decline taps from the CallStyle notification or IncomingCallActivity with strict callId validation. */
    fun declineFromNotification(context: Context, callId: String): Boolean {
      if (callId.isBlank()) {
        return false
      }
      val existing = sharedInstance
      if (existing != null) {
        if (!existing.isRingingCall(callId)) {
          return false
        }
        return existing.declineCall(callId)
      }
      val pending = VoiceCallEventHub.pendingIncomingCall
      if (pending == null || pending["callId"] != callId || pending["answered"] == true) {
        return false
      }
      IncomingCallNotificationHelper.releaseShortWakeLock()
      VoiceCallSignalingService.exitRinging(context, callId)
      val nm = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(IncomingCallNotificationHelper.RING_NOTIFICATION_ID)
      VoiceCallEventHub.clearPendingIncomingCall(callId)
      VoiceCallEventHub.emit("onIncomingCallDeclined", mapOf("callId" to callId, "reason" to "declined"))
      return true
    }

    /** Handles Answer taps from the CallStyle notification or IncomingCallActivity with strict callId validation. */
    fun answerFromNotification(context: Context, callId: String): Boolean {
      if (callId.isBlank()) {
        return false
      }
      val existing = sharedInstance
      if (existing != null) {
        if (!existing.isRingingCall(callId)) {
          return false
        }
        return existing.answerCall(callId)
      }
      val pending = VoiceCallEventHub.pendingIncomingCall
      if (pending == null || pending["callId"] != callId || pending["answered"] == true) {
        return false
      }
      VoiceCallEventHub.markPendingCallAnswered(callId)
      IncomingCallNotificationHelper.releaseShortWakeLock()
      VoiceCallSignalingService.exitRinging(context, callId)
      val nm = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(IncomingCallNotificationHelper.RING_NOTIFICATION_ID)
      VoiceCallSignalingService.setInCall(context, true)
      VoiceCallEventHub.emit("onIncomingCallAnswered", mapOf("callId" to callId))
      return true
    }

    /**
     * Cancels an incoming ring triggered by remote signaling (`incoming-call-canceled`).
     * Never disconnects a call already answered locally on this device.
     */
    fun cancelFromSignaling(context: Context, callId: String, reason: String) {
      val existing = sharedInstance
      if (existing != null) {
        existing.cancelIncomingRing(callId, reason)
        return
      }
      val pending = VoiceCallEventHub.pendingIncomingCall
      if (pending != null && pending["callId"] == callId && pending["answered"] == true) {
        return
      }
      IncomingCallNotificationHelper.releaseShortWakeLock()
      VoiceCallSignalingService.exitRinging(context, callId)
      val nm = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(IncomingCallNotificationHelper.RING_NOTIFICATION_ID)
      VoiceCallEventHub.clearPendingIncomingCall(callId)
      VoiceCallEventHub.emit(
        "onIncomingCallCanceled",
        mapOf("callId" to callId, "reason" to reason)
      )
    }
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val mainHandler = Handler(Looper.getMainLooper())
  private val callsManager = CallsManager(context)

  @Volatile
  private var telecomRegistered = false

  @Volatile
  private var activeCallId: String? = null

  @Volatile
  private var answeringCallId: String? = null

  @Volatile
  private var answeredCallId: String? = null

  @Volatile
  private var canceledCallId: String? = null

  @Volatile
  private var lastDirectLaunchedCallId: String? = null

  @Volatile
  private var activeCallScope: CallControlScope? = null

  @Volatile
  private var callTerminatedSignal: CompletableDeferred<Unit>? = null
  private var ringTimeoutRunnable: Runnable? = null

  init {
    sharedInstance = this
    VoiceCallEventHub.onActivityAnswer = { callId -> answerCall(callId) }
    VoiceCallEventHub.onActivityDecline = { callId -> declineCall(callId) }
  }

  fun hasActiveCall(): Boolean =
    activeCallId != null || answeredCallId != null || answeringCallId != null

  fun isRingingCall(callId: String): Boolean =
    canAcceptCallNotificationAction(activeCallId, answeringCallId, answeredCallId, callId)

  fun registerTelecom(): Boolean {
    if (telecomRegistered) {
      return true
    }
    return try {
      callsManager.registerAppWithTelecom(CallsManager.CAPABILITY_BASELINE)
      telecomRegistered = true
      true
    } catch (e: Exception) {
      Log.w(TAG, "registerAppWithTelecom failed (will use FullScreenIntent fallback): ${e.message}")
      false
    }
  }

  fun presentIncomingCall(
    callId: String,
    callerName: String,
    headline: String,
    ringTimeoutMs: Long,
    onPromoteRingingForeground: (() -> Boolean)? = null
  ): Boolean {
    if (activeCallId != null) {
      return false
    }
    activeCallId = callId
    answeringCallId = null
    canceledCallId = null
    val safeCaller = IncomingCallNotificationHelper.normalizeCallerName(callerName)
    val safeHeadline = IncomingCallNotificationHelper.normalizeHeadline(headline)

    // 1) Short-lived screen WakeLock (<= 5s) so locked/screen-off devices light up immediately.
    IncomingCallNotificationHelper.acquireShortWakeLock(context)

    val postFallbackNotification: () -> Unit = {
      runCatching {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.notify(
          IncomingCallNotificationHelper.RING_NOTIFICATION_ID,
          IncomingCallNotificationHelper.buildIncomingCallNotification(
            context,
            callId,
            safeCaller,
            safeHeadline
          )
        )
      }.onFailure { err ->
        Log.w(TAG, "Fallback CallStyle notification failed (callId=$callId): ${err.message}")
      }
    }

    // 2) Official Android 12-16 CallStyle notification promoted on PHONE_CALL FGS (single-shot fallback to nm.notify).
    val handledByForeground = onPromoteRingingForeground?.invoke()
      ?: VoiceCallSignalingService.enterRinging(
        context,
        callId,
        safeCaller,
        safeHeadline,
        onFallbackNotify = postFallbackNotification
      )
    if (!handledByForeground) {
      postFallbackNotification()
    }

    // 3) Secondary lock-screen guarantee: one deduplicated BAL-aware direct launch when off-screen/background.
    val shouldLaunchDirectly = IncomingCallNotificationHelper.shouldAttemptDirectActivityLaunch(
      isInteractive = IncomingCallNotificationHelper.isScreenInteractive(context),
      isAppInForeground = IncomingCallNotificationHelper.isAppInForeground(context),
      alreadyLaunchedSameCallId = lastDirectLaunchedCallId == callId
    )
    if (shouldLaunchDirectly) {
      lastDirectLaunchedCallId = callId
      IncomingCallNotificationHelper.tryLaunchIncomingCallActivityDirectly(
        context,
        callId,
        safeCaller,
        safeHeadline
      )
    }

    registerTelecom()
    armRingTimeout(callId, ringTimeoutMs)

    if (telecomRegistered) {
      val attributes = CallAttributesCompat(
        displayName = safeCaller,
        address = Uri.parse("sip:orca-switchboard@local"),
        direction = CallAttributesCompat.DIRECTION_INCOMING,
        callType = CallAttributesCompat.CALL_TYPE_AUDIO_CALL,
        callCapabilities = CallAttributesCompat.SUPPORTS_SET_INACTIVE
      )
      val doneSignal = CompletableDeferred<Unit>()
      callTerminatedSignal = doneSignal
      scope.launch {
        var myScope: CallControlScope? = null
        try {
          callsManager.addCall(
            callAttributes = attributes,
            onAnswer = { _ ->
              if (canceledCallId != callId && (activeCallId == callId || answeringCallId == callId)) {
                onAnsweredInternal(callId)
              }
            },
            onDisconnect = { _ ->
              if (
                canceledCallId != callId &&
                (activeCallId == callId || answeredCallId == callId || answeringCallId == callId)
              ) {
                onDisconnectedInternal(callId, "headset_or_telecom")
              }
              doneSignal.complete(Unit)
            },
            onSetActive = {
              routeGuard.setCallAudioActive(true)
            },
            onSetInactive = {
              // Keep call alive cleanly without dropping audio route.
            }
          ) {
            myScope = this
            if (activeCallId == callId && canceledCallId != callId) {
              activeCallScope = this
            }
            // CallControlScope implements CoroutineScope; block itself is non-suspend in core-telecom 1.0.0.
            launch {
              doneSignal.await()
            }
          }
        } catch (e: Exception) {
          Log.w(TAG, "core-telecom addCall fell back to FullScreenIntent: ${e.message}")
        } finally {
          if (myScope != null && activeCallScope === myScope) {
            activeCallScope = null
          }
          if (callTerminatedSignal === doneSignal) {
            callTerminatedSignal = null
          }
        }
      }
    }
    return true
  }

  /**
   * Stops an unanswered incoming ring when canceled/superseded/answered on another device.
   * Crucially ignores any cancel echo for a call already answered or being answered locally.
   */
  fun cancelIncomingRing(callId: String, reason: String) {
    if (answeredCallId == callId || answeringCallId == callId) {
      return
    }
    if (activeCallId != callId) {
      // Still clean up stale pending call metadata & JS banner if non-answered.
      val pending = VoiceCallEventHub.pendingIncomingCall
      if (pending != null && pending["callId"] == callId && pending["answered"] != true) {
        VoiceCallSignalingService.exitRinging(context, callId)
        VoiceCallEventHub.clearPendingIncomingCall(callId)
        VoiceCallEventHub.emit(
          "onIncomingCallCanceled",
          mapOf("callId" to callId, "reason" to reason)
        )
      }
      return
    }
    canceledCallId = callId
    cancelRingNotificationAndTimeout(callId)
    val control = activeCallScope
    val signal = callTerminatedSignal
    activeCallScope = null
    callTerminatedSignal = null
    activeCallId = null
    if (control != null) {
      scope.launch {
        try {
          val cause = when (reason) {
            "answered" -> DisconnectCause.ANSWERED_ELSEWHERE
            "no_answer" -> DisconnectCause.MISSED
            else -> DisconnectCause.CANCELED
          }
          control.disconnect(DisconnectCause(cause))
        } catch (_: Exception) {
        }
        signal?.complete(Unit)
      }
    } else {
      signal?.complete(Unit)
    }
    VoiceCallEventHub.clearPendingIncomingCall(callId)
    VoiceCallEventHub.emit(
      "onIncomingCallCanceled",
      mapOf("callId" to callId, "reason" to reason)
    )
  }

  fun answerCall(callId: String): Boolean {
    if (activeCallId != callId) {
      return false
    }
    if (answeringCallId == callId || answeredCallId == callId) {
      return true
    }
    answeringCallId = callId
    VoiceCallEventHub.markPendingCallAnswered(callId)
    cancelRingNotificationAndTimeout(callId)
    val control = activeCallScope
    if (control != null) {
      scope.launch {
        try {
          control.answer(CallAttributesCompat.CALL_TYPE_AUDIO_CALL)
        } catch (_: Exception) {
        }
        if (answeringCallId == callId || activeCallId == callId) {
          onAnsweredInternal(callId)
        }
      }
    } else {
      onAnsweredInternal(callId)
    }
    return true
  }

  fun declineCall(callId: String): Boolean {
    if (activeCallId != callId) {
      return false
    }
    canceledCallId = callId
    cancelRingNotificationAndTimeout(callId)
    val control = activeCallScope
    val signal = callTerminatedSignal
    activeCallScope = null
    callTerminatedSignal = null
    activeCallId = null
    if (answeringCallId == callId) {
      answeringCallId = null
    }
    if (answeredCallId == callId) {
      answeredCallId = null
    }
    if (control != null) {
      scope.launch {
        try {
          control.disconnect(DisconnectCause(DisconnectCause.REJECTED))
        } catch (_: Exception) {
        }
        signal?.complete(Unit)
      }
    } else {
      signal?.complete(Unit)
    }
    VoiceCallEventHub.clearPendingIncomingCall(callId)
    routeGuard.setCallAudioActive(false)
    VoiceCallSignalingService.setInCall(context, false)
    VoiceCallEventHub.emit("onIncomingCallDeclined", mapOf("callId" to callId, "reason" to "declined"))
    return true
  }

  fun endCall(callId: String): Boolean {
    if (activeCallId != null && activeCallId != callId) {
      return false
    }
    canceledCallId = callId
    cancelRingNotificationAndTimeout(callId)
    val control = activeCallScope
    val signal = callTerminatedSignal
    activeCallScope = null
    callTerminatedSignal = null
    if (answeringCallId == callId) {
      answeringCallId = null
    }
    if (control != null) {
      scope.launch {
        try {
          control.disconnect(DisconnectCause(DisconnectCause.LOCAL))
        } catch (_: Exception) {
        }
        signal?.complete(Unit)
      }
    } else {
      signal?.complete(Unit)
    }
    onDisconnectedInternal(callId, "local_end")
    return true
  }

  private fun onAnsweredInternal(callId: String) {
    if (answeredCallId == callId) {
      return
    }
    answeredCallId = callId
    if (answeringCallId == callId) {
      answeringCallId = null
    }
    cancelRingNotificationAndTimeout(callId)
    VoiceCallEventHub.markPendingCallAnswered(callId)
    routeGuard.setCallAudioActive(true)
    VoiceCallSignalingService.setInCall(context, true)
    VoiceCallEventHub.emit("onIncomingCallAnswered", mapOf("callId" to callId))
  }

  private fun onDisconnectedInternal(callId: String, reason: String) {
    if (activeCallId == callId) {
      activeCallId = null
    }
    if (answeringCallId == callId) {
      answeringCallId = null
    }
    if (answeredCallId == callId) {
      answeredCallId = null
    }
    if (activeCallId == null) {
      cancelRingNotificationAndTimeout(callId)
      routeGuard.setCallAudioActive(false)
      VoiceCallSignalingService.setInCall(context, false)
    }
    VoiceCallEventHub.clearPendingIncomingCall(callId)
    VoiceCallEventHub.emit("onCallDisconnected", mapOf("callId" to callId, "reason" to reason))
  }

  private fun armRingTimeout(callId: String, timeoutMs: Long) {
    ringTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
    val runnable = Runnable {
      if (activeCallId == callId && answeredCallId != callId && answeringCallId != callId) {
        declineCall(callId)
      }
    }
    ringTimeoutRunnable = runnable
    mainHandler.postDelayed(runnable, timeoutMs.coerceAtLeast(5_000L))
  }

  private fun cancelRingNotificationAndTimeout(callId: String? = null) {
    ringTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
    ringTimeoutRunnable = null
    if (callId == null || lastDirectLaunchedCallId == callId) {
      lastDirectLaunchedCallId = null
    }
    IncomingCallNotificationHelper.releaseShortWakeLock()
    VoiceCallSignalingService.exitRinging(context, callId)
    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    nm?.cancel(IncomingCallNotificationHelper.RING_NOTIFICATION_ID)
  }
}
