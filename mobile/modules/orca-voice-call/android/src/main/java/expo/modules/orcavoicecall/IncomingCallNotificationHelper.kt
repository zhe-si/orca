package expo.modules.orcavoicecall

import android.app.ActivityManager
import android.app.ActivityOptions
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person

/**
 * Shared thread-safe short wake-lock guard used directly by IncomingCallNotificationHelper
 * in production and exercised by JVM unit tests: enforces [1s, 5s] timeout clamping, releases
 * any prior lock on re-acquire, schedules automatic release, and makes release() idempotent.
 */
internal class ShortWakeLockGuard<T>(
  private val releaseImpl: (T) -> Unit,
  private val maxTimeoutMs: Long = IncomingCallNotificationHelper.WAKE_LOCK_TIMEOUT_MS,
  private val scheduleAutoRelease: ((delayMs: Long, onExpire: () -> Unit) -> (() -> Unit)?)? = null
) {
  private val lock = Any()
  private var held: T? = null
  private var cancelScheduledRelease: (() -> Unit)? = null

  fun isHeld(): Boolean = synchronized(lock) { held != null }

  fun acquire(
    requestedTimeoutMs: Long = maxTimeoutMs,
    acquireImpl: (timeoutMs: Long) -> T?
  ): Boolean {
    val safeTimeout = requestedTimeoutMs.coerceIn(1_000L, maxTimeoutMs)
    synchronized(lock) {
      releaseLocked()
      val next = runCatching { acquireImpl(safeTimeout) }.getOrNull() ?: return false
      held = next
      cancelScheduledRelease = scheduleAutoRelease?.let { scheduler ->
        runCatching { scheduler(safeTimeout) { release() } }.getOrNull()
      }
      return true
    }
  }

  fun release() {
    synchronized(lock) {
      releaseLocked()
    }
  }

  private fun releaseLocked() {
    val cancelTimer = cancelScheduledRelease
    cancelScheduledRelease = null
    if (cancelTimer != null) {
      runCatching { cancelTimer() }
    }
    val current = held
    held = null
    if (current != null) {
      runCatching { releaseImpl(current) }
    }
  }
}

/**
 * Official Android 12-16 NotificationCompat.CallStyle incoming call notification builder,
 * short-lived screen WakeLock manager, and BAL-compatible direct IncomingCallActivity launcher.
 */
object IncomingCallNotificationHelper {
  private const val TAG = "OrcaIncomingCallNotif"
  const val RING_CHANNEL_ID = "orca_voice_incoming_ring_v2"
  private const val LEGACY_RING_CHANNEL_ID = "orca_voice_incoming_ring_channel"
  const val RING_NOTIFICATION_ID = 41002
  const val FULL_SCREEN_REQUEST_CODE = 41002
  const val ANSWER_REQUEST_CODE = 41003
  const val DECLINE_REQUEST_CODE = 41004
  const val ACTION_DECLINE_INCOMING_CALL = "expo.modules.orcavoicecall.ACTION_DECLINE_INCOMING_CALL"
  const val EXTRA_CALL_ID = "call_id"
  const val WAKE_LOCK_TIMEOUT_MS = 5_000L

  private val mainHandler: Handler by lazy { Handler(Looper.getMainLooper()) }
  private val wakeLockGuard = ShortWakeLockGuard<PowerManager.WakeLock>(
    releaseImpl = { wl ->
      if (wl.isHeld) {
        wl.release()
      }
    },
    scheduleAutoRelease = { delayMs, onExpire ->
      val task = Runnable { onExpire() }
      mainHandler.postDelayed(task, delayMs)
      ({ mainHandler.removeCallbacks(task) })
    }
  )

  internal fun shouldAttemptDirectActivityLaunch(
    isInteractive: Boolean,
    isAppInForeground: Boolean,
    alreadyLaunchedSameCallId: Boolean
  ): Boolean {
    if (alreadyLaunchedSameCallId) {
      return false
    }
    return !isInteractive || !isAppInForeground
  }

  internal fun normalizeCallerName(raw: String?): String =
    raw?.trim()?.takeIf { it.isNotEmpty() } ?: "栗子"

  internal fun normalizeHeadline(raw: String?): String =
    raw?.trim()?.takeIf { it.isNotEmpty() } ?: "有重要事项需要你拍板"

  fun ensureIncomingCallChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      return
    }
    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    runCatching { nm.deleteNotificationChannel(LEGACY_RING_CHANNEL_ID) }
    if (nm.getNotificationChannel(RING_CHANNEL_ID) != null) {
      return
    }
    val ringtoneUri = runCatching {
      RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
    }.getOrNull()
    val audioAttributes = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()
    val channel = NotificationChannel(
      RING_CHANNEL_ID,
      "栗子来电",
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      enableVibration(true)
      setSound(ringtoneUri, audioAttributes)
      runCatching { setBypassDnd(true) }
    }
    nm.createNotificationChannel(channel)
  }

  internal data class IncomingCallNotificationSpec(
    val channelId: String,
    val notificationId: Int,
    val callId: String,
    val callerName: String,
    val headline: String,
    val personImportant: Boolean,
    val category: String,
    val priority: Int,
    val visibility: Int,
    val ongoing: Boolean,
    val autoCancel: Boolean,
    val highPriorityFullScreen: Boolean
  )

  internal fun buildNotificationSpec(
    callId: String,
    callerName: String?,
    headline: String?
  ): IncomingCallNotificationSpec = IncomingCallNotificationSpec(
    channelId = RING_CHANNEL_ID,
    notificationId = RING_NOTIFICATION_ID,
    callId = callId,
    callerName = normalizeCallerName(callerName),
    headline = normalizeHeadline(headline),
    personImportant = true,
    category = NotificationCompat.CATEGORY_CALL,
    priority = NotificationCompat.PRIORITY_MAX,
    visibility = NotificationCompat.VISIBILITY_PUBLIC,
    ongoing = true,
    autoCancel = false,
    highPriorityFullScreen = true
  )

  /**
   * Builds an official Android 12-16 NotificationCompat.CallStyle.forIncomingCall notification
   * so ColorOS 16 / Android 16 SystemUI recognizes it as an authentic telecom incoming call rather
   * than downgrading it to notification_type=others / IMPORTANCE_DEFAULT and suppressing FSI.
   */
  fun buildIncomingCallNotification(
    context: Context,
    callId: String,
    callerName: String,
    headline: String
  ): Notification {
    val appCtx = context.applicationContext
    ensureIncomingCallChannel(appCtx)

    val spec = buildNotificationSpec(callId, callerName, headline)
    val callerPerson = Person.Builder()
      .setName(spec.callerName)
      .setImportant(spec.personImportant)
      .build()

    val activityOptionsBundle = buildBackgroundStartOptionsBundle()
    val fullScreenIntent = IncomingCallActivity.createIntent(
      appCtx,
      spec.callId,
      spec.callerName,
      spec.headline
    )
    val fullScreenPending = PendingIntent.getActivity(
      appCtx,
      FULL_SCREEN_REQUEST_CODE,
      fullScreenIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      activityOptionsBundle
    )

    val answerIntent = IncomingCallActivity.createAnswerIntent(
      appCtx,
      spec.callId,
      spec.callerName,
      spec.headline
    )
    val answerPending = PendingIntent.getActivity(
      appCtx,
      ANSWER_REQUEST_CODE,
      answerIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      activityOptionsBundle
    )

    val declineIntent = CallNotificationActionReceiver.createDeclineIntent(appCtx, spec.callId)
    val declinePending = PendingIntent.getBroadcast(
      appCtx,
      DECLINE_REQUEST_CODE,
      declineIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val iconId = appCtx.resources.getIdentifier("ic_orca_call_stat", "drawable", appCtx.packageName)
      .takeIf { it != 0 } ?: android.R.drawable.sym_call_incoming

    return NotificationCompat.Builder(appCtx, spec.channelId)
      .setSmallIcon(iconId)
      .setContentTitle(spec.callerName)
      .setContentText(spec.headline)
      .setStyle(
        NotificationCompat.CallStyle.forIncomingCall(
          callerPerson,
          declinePending,
          answerPending
        )
      )
      .setCategory(spec.category)
      .setPriority(spec.priority)
      .setVisibility(spec.visibility)
      .setOngoing(spec.ongoing)
      .setAutoCancel(spec.autoCancel)
      .setContentIntent(fullScreenPending)
      .setFullScreenIntent(fullScreenPending, spec.highPriorityFullScreen)
      .build()
  }

  /**
   * Acquires a short-lived (<= 5s) screen-wakeup WakeLock so locked/screen-off devices light up
   * immediately on incoming call. Automatically releases after 5s and whenever releaseShortWakeLock() runs.
   */
  fun acquireShortWakeLock(context: Context, timeoutMs: Long = WAKE_LOCK_TIMEOUT_MS): Boolean {
    val appCtx = context.applicationContext
    val pm = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
    return wakeLockGuard.acquire(timeoutMs) { safeTimeout ->
      runCatching {
        @Suppress("DEPRECATION")
        val flags =
          PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
            PowerManager.ACQUIRE_CAUSES_WAKEUP or
            PowerManager.ON_AFTER_RELEASE
        pm.newWakeLock(flags, "${appCtx.packageName}:IncomingCallWake").apply {
          setReferenceCounted(false)
          acquire(safeTimeout)
        }
      }.getOrElse { err ->
        Log.w(TAG, "Unable to acquire incoming call screen WakeLock: ${err.message}")
        null
      }
    }
  }

  fun releaseShortWakeLock() {
    wakeLockGuard.release()
  }

  fun isScreenInteractive(context: Context): Boolean {
    val pm = context.applicationContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
    return runCatching { pm?.isInteractive == true }.getOrDefault(false)
  }

  fun isAppInForeground(context: Context): Boolean {
    val appCtx = context.applicationContext
    return runCatching {
      val am = appCtx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return@runCatching false
      val myPkg = appCtx.packageName
      am.runningAppProcesses?.any { proc ->
        proc.processName == myPkg &&
          proc.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
      } == true
    }.getOrDefault(false)
  }

  /**
   * Secondary lock-screen guarantee alongside CallStyle FSI + PHONE_CALL FGS:
   * attempts a BAL-aware direct startActivity(IncomingCallActivity) when the screen is off or
   * the app is backgrounded. Always wrapped in runCatching so OEM BAL refusals never crash.
   */
  fun tryLaunchIncomingCallActivityDirectly(
    context: Context,
    callId: String,
    callerName: String,
    headline: String
  ): Boolean {
    val appCtx = context.applicationContext
    val intent = IncomingCallActivity.createIntent(
      appCtx,
      callId,
      normalizeCallerName(callerName),
      normalizeHeadline(headline)
    ).apply {
      addFlags(Intent.FLAG_ACTIVITY_NO_USER_ACTION)
    }
    return runCatching {
      val options = buildBackgroundStartOptionsBundle()
      if (options != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        appCtx.startActivity(intent, options)
      } else {
        appCtx.startActivity(intent)
      }
      true
    }.getOrElse { err ->
      Log.w(TAG, "Direct IncomingCallActivity launch deferred to FSI: ${err.message}")
      false
    }
  }

  internal enum class BackgroundStartModeStrategy {
    NONE,
    API_34_SENDER_ALLOWED,
    API_35_SENDER_AND_CREATOR_ALLOWED,
    API_36_SENDER_AND_CREATOR_ALLOW_ALWAYS
  }

  internal fun resolveBackgroundStartModeStrategy(sdkInt: Int): BackgroundStartModeStrategy = when {
    sdkInt >= 36 -> BackgroundStartModeStrategy.API_36_SENDER_AND_CREATOR_ALLOW_ALWAYS
    sdkInt >= 35 -> BackgroundStartModeStrategy.API_35_SENDER_AND_CREATOR_ALLOWED
    sdkInt >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> BackgroundStartModeStrategy.API_34_SENDER_ALLOWED
    else -> BackgroundStartModeStrategy.NONE
  }

  fun buildBackgroundStartOptionsBundle(): Bundle? {
    val strategy = resolveBackgroundStartModeStrategy(Build.VERSION.SDK_INT)
    if (strategy == BackgroundStartModeStrategy.NONE) {
      return null
    }
    return runCatching {
      val options = ActivityOptions.makeBasic()
      when (strategy) {
        BackgroundStartModeStrategy.API_36_SENDER_AND_CREATOR_ALLOW_ALWAYS -> {
          options.setPendingIntentBackgroundActivityStartMode(
            ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOW_ALWAYS
          )
          options.setPendingIntentCreatorBackgroundActivityStartMode(
            ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOW_ALWAYS
          )
        }
        BackgroundStartModeStrategy.API_35_SENDER_AND_CREATOR_ALLOWED -> {
          @Suppress("DEPRECATION")
          options.setPendingIntentBackgroundActivityStartMode(
            ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED
          )
          @Suppress("DEPRECATION")
          options.setPendingIntentCreatorBackgroundActivityStartMode(
            ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED
          )
        }
        BackgroundStartModeStrategy.API_34_SENDER_ALLOWED -> {
          @Suppress("DEPRECATION")
          options.setPendingIntentBackgroundActivityStartMode(
            ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED
          )
        }
        BackgroundStartModeStrategy.NONE -> return null
      }
      options.toBundle()
    }.getOrNull()
  }
}
