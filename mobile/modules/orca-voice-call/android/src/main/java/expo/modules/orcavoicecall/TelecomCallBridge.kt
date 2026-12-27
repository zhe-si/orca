package expo.modules.orcavoicecall

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.net.Uri
import android.os.Build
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
    private const val RING_CHANNEL_ID = "orca_voice_incoming_ring_channel"
    private const val RING_NOTIFICATION_ID = 41002

    @Volatile
    private var sharedInstance: TelecomCallBridge? = null

    fun peekSharedInstance(): TelecomCallBridge? = sharedInstance

    fun clearSharedInstance(expected: TelecomCallBridge?) {
      if (expected == null || sharedInstance === expected) {
        sharedInstance = null
      }
    }

    /** Routes signaling-service incoming calls cleanly via Telecom + FullScreenIntent (no background startActivity). */
    fun presentFromSignaling(
      context: Context,
      callId: String,
      callerName: String,
      headline: String,
      ringTimeoutMs: Long
    ): Boolean {
      val existing = sharedInstance
      if (existing != null) {
        return existing.presentIncomingCall(callId, callerName, headline, ringTimeoutMs)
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
      return created.presentIncomingCall(callId, callerName, headline, ringTimeoutMs)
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
      val nm = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(RING_NOTIFICATION_ID)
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
    ringTimeoutMs: Long
  ): Boolean {
    if (activeCallId != null) {
      return false
    }
    activeCallId = callId
    answeringCallId = null
    canceledCallId = null
    registerTelecom()
    postFullScreenIncomingNotification(callId, callerName, headline)
    armRingTimeout(callId, ringTimeoutMs)

    if (telecomRegistered) {
      val attributes = CallAttributesCompat(
        displayName = callerName,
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
        VoiceCallEventHub.clearPendingIncomingCall(callId)
        VoiceCallEventHub.emit(
          "onIncomingCallCanceled",
          mapOf("callId" to callId, "reason" to reason)
        )
      }
      return
    }
    canceledCallId = callId
    cancelRingNotificationAndTimeout()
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
    answeringCallId = callId
    VoiceCallEventHub.markPendingCallAnswered(callId)
    cancelRingNotificationAndTimeout()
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
    cancelRingNotificationAndTimeout()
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
    cancelRingNotificationAndTimeout()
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
    cancelRingNotificationAndTimeout()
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
      cancelRingNotificationAndTimeout()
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

  private fun cancelRingNotificationAndTimeout() {
    ringTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
    ringTimeoutRunnable = null
    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    nm?.cancel(RING_NOTIFICATION_ID)
  }

  private fun postFullScreenIncomingNotification(
    callId: String,
    callerName: String,
    headline: String
  ) {
    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm.getNotificationChannel(RING_CHANNEL_ID) == null) {
      val channel = NotificationChannel(
        RING_CHANNEL_ID,
        "Orca 秘书总机来电",
        NotificationManager.IMPORTANCE_HIGH
      ).apply {
        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        enableVibration(true)
      }
      nm.createNotificationChannel(channel)
    }

    val fullScreenIntent = IncomingCallActivity.createIntent(context, callId, callerName, headline)
    val fullScreenPending = PendingIntent.getActivity(
      context,
      41002,
      fullScreenIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val iconId = context.resources.getIdentifier("ic_orca_call_stat", "drawable", context.packageName)
      .takeIf { it != 0 } ?: android.R.drawable.sym_call_incoming

    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(context, RING_CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(context)
    }

    val notification = builder
      .setSmallIcon(iconId)
      .setContentTitle(callerName)
      .setContentText(headline)
      .setCategory(Notification.CATEGORY_CALL)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .setOngoing(true)
      .setAutoCancel(true)
      .setFullScreenIntent(fullScreenPending, true)
      .build()

    nm.notify(RING_NOTIFICATION_ID, notification)
  }
}
