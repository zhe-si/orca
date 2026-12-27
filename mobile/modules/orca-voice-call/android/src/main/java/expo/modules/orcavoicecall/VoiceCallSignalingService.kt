package expo.modules.orcavoicecall

import android.Manifest
import android.app.ForegroundServiceStartNotAllowedException
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.math.min

/**
 * Lightweight native keep-alive signaling Foreground Service for OnePlus (Android 16) +
 * Huawei (HarmonyOS 4) without relying on FCM or OEM enterprise push.
 * - Uses ServiceCompat.startForeground with strict permission-checked service types (no crashing 2-arg fallback).
 * - Routes incoming call frames through TelecomCallBridge (CATEGORY_CALL + FullScreenIntent), never background startActivity.
 * - Stops cleanly on setInCall(false) when signaling standby is not active.
 */
class VoiceCallSignalingService : Service() {
  companion object {
    private const val TAG = "OrcaVoiceSignaling"
    private const val CHANNEL_ID = "orca_voice_signaling_channel"
    private const val NOTIFICATION_ID = 41001
    private const val ACTION_START = "expo.modules.orcavoicecall.ACTION_START_SIGNALING"
    private const val ACTION_STOP = "expo.modules.orcavoicecall.ACTION_STOP_SIGNALING"
    private const val ACTION_SET_IN_CALL = "expo.modules.orcavoicecall.ACTION_SET_IN_CALL"
    private const val EXTRA_PRIMARY_URL = "primary_url"
    private const val EXTRA_FALLBACK_URL = "fallback_url"
    private const val EXTRA_AUTH_HEADER = "auth_header"
    private const val EXTRA_IN_CALL = "in_call"

    fun start(
      context: Context,
      primaryUrl: String,
      fallbackUrl: String?,
      authHeader: String?
    ) {
      val intent = Intent(context, VoiceCallSignalingService::class.java).apply {
        action = ACTION_START
        putExtra(EXTRA_PRIMARY_URL, primaryUrl)
        if (!fallbackUrl.isNullOrBlank()) {
          putExtra(EXTRA_FALLBACK_URL, fallbackUrl)
        }
        if (!authHeader.isNullOrBlank()) {
          putExtra(EXTRA_AUTH_HEADER, authHeader)
        }
      }
      try {
        ContextCompat.startForegroundService(context, intent)
      } catch (e: Exception) {
        Log.w(TAG, "Unable to start signaling foreground service: ${e.message}")
        VoiceCallEventHub.emit(
          "onSignalingStateChanged",
          mapOf("state" to "error", "message" to (e.message ?: "foreground_start_denied"))
        )
      }
    }

    fun setInCall(context: Context, inCall: Boolean) {
      val intent = Intent(context, VoiceCallSignalingService::class.java).apply {
        action = ACTION_SET_IN_CALL
        putExtra(EXTRA_IN_CALL, inCall)
      }
      try {
        if (inCall) {
          ContextCompat.startForegroundService(context, intent)
        } else {
          context.startService(intent)
        }
      } catch (e: Exception) {
        Log.w(TAG, "setInCall($inCall) skipped: ${e.message}")
      }
    }

    fun stop(context: Context) {
      val intent = Intent(context, VoiceCallSignalingService::class.java).apply {
        action = ACTION_STOP
      }
      try {
        context.stopService(intent)
      } catch (_: Exception) {
      }
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val client = OkHttpClient.Builder()
    .pingInterval(45, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .build()

  private var primaryUrl: String = ""
  private var fallbackUrl: String = ""
  private var authHeader: String = ""
  private var signalingActive = false
  private var usingFallback = false
  private var reconnectAttempt = 0
  private var stopped = false
  private var activeSocket: WebSocket? = null
  private var reconnectRunnable: Runnable? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        stopped = true
        signalingActive = false
        disconnectSocket()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_SET_IN_CALL -> {
        val inCall = intent.getBooleanExtra(EXTRA_IN_CALL, false)
        if (!inCall && !signalingActive) {
          ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
          stopSelf()
          return START_NOT_STICKY
        }
        if (!promoteForeground(inCall)) {
          stopSelf()
          return START_NOT_STICKY
        }
        return if (signalingActive) START_STICKY else START_NOT_STICKY
      }
      else -> {
        stopped = false
        signalingActive = true
        primaryUrl = intent?.getStringExtra(EXTRA_PRIMARY_URL) ?: primaryUrl
        fallbackUrl = intent?.getStringExtra(EXTRA_FALLBACK_URL) ?: fallbackUrl
        authHeader = intent?.getStringExtra(EXTRA_AUTH_HEADER) ?: authHeader
        if (!promoteForeground(inCall = false)) {
          signalingActive = false
          stopSelf()
          return START_NOT_STICKY
        }
        if (primaryUrl.isNotBlank()) {
          usingFallback = false
          reconnectAttempt = 0
          connectSignaling()
        }
        return START_STICKY
      }
    }
  }

  override fun onDestroy() {
    stopped = true
    signalingActive = false
    disconnectSocket()
    super.onDestroy()
  }

  private fun hasPermission(permission: String): Boolean {
    return ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED
  }

  private fun resolveForegroundServiceType(inCall: Boolean): Int {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return 0
    }
    if (inCall) {
      var type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
      } else {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
        hasPermission(Manifest.permission.RECORD_AUDIO)
      ) {
        type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      }
      return type
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
      val btPermGranted = hasPermission(Manifest.permission.BLUETOOTH_CONNECT)
      if (btPermGranted) {
        type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
      }
      return type
    }
    return 0
  }

  private fun promoteForeground(inCall: Boolean): Boolean {
    ensureNotificationChannel()
    val notification = buildNotification(inCall)
    val serviceType = resolveForegroundServiceType(inCall)
    return try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, serviceType)
      true
    } catch (e: SecurityException) {
      Log.e(TAG, "Foreground service rejected by OS permission check: ${e.message}")
      VoiceCallEventHub.emit(
        "onSignalingStateChanged",
        mapOf("state" to "error", "message" to (e.message ?: "security_exception"))
      )
      false
    } catch (e: Exception) {
      val isStartBlocked = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        e is ForegroundServiceStartNotAllowedException
      Log.e(TAG, "Foreground promotion failed (startBlocked=$isStartBlocked): ${e.message}")
      VoiceCallEventHub.emit(
        "onSignalingStateChanged",
        mapOf("state" to "error", "message" to (e.message ?: "foreground_promotion_failed"))
      )
      false
    }
  }

  private fun ensureNotificationChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      return
    }
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (nm.getNotificationChannel(CHANNEL_ID) != null) {
      return
    }
    val channel = NotificationChannel(
      CHANNEL_ID,
      "Orca 秘书总机待命",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      setShowBadge(false)
      enableVibration(false)
    }
    nm.createNotificationChannel(channel)
  }

  private fun buildNotification(inCall: Boolean): Notification {
    val iconId = resources.getIdentifier("ic_orca_call_stat", "drawable", packageName)
      .takeIf { it != 0 } ?: android.R.drawable.sym_def_app_icon
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
    val pendingIntent = launchIntent?.let {
      PendingIntent.getActivity(
        this,
        0,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    }
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    return builder
      .setSmallIcon(iconId)
      .setContentTitle(if (inCall) "Orca 语音秘书通话中" else "Orca 秘书总机待命中")
      .setContentText(
        if (inCall) "耳机全双工实时通话中" else "保持极低功耗信令通道，重要事项主动致电"
      )
      .setOngoing(true)
      .apply { if (pendingIntent != null) setContentIntent(pendingIntent) }
      .build()
  }

  private fun connectSignaling() {
    if (stopped) {
      return
    }
    disconnectSocket()
    val targetUrl = if (usingFallback && fallbackUrl.isNotBlank()) fallbackUrl else primaryUrl
    if (targetUrl.isBlank()) {
      return
    }
    val routeName = if (usingFallback && fallbackUrl.isNotBlank()) "fallback" else "primary_wireguard"
    val reqBuilder = Request.Builder().url(targetUrl)
    if (authHeader.isNotBlank()) {
      reqBuilder.addHeader("Authorization", authHeader)
    }
    VoiceCallEventHub.emit(
      "onSignalingStateChanged",
      mapOf("state" to "connecting", "route" to routeName)
    )
    activeSocket = client.newWebSocket(
      reqBuilder.build(),
      object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          reconnectAttempt = 0
          VoiceCallEventHub.emit(
            "onSignalingStateChanged",
            mapOf("state" to "connected", "route" to routeName)
          )
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          handleSignalingFrame(text)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          scheduleReconnect()
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          Log.w(TAG, "Signaling socket failure on $routeName: ${t.message}")
          if (fallbackUrl.isNotBlank()) {
            usingFallback = !usingFallback
          }
          scheduleReconnect()
        }
      }
    )
  }

  private fun handleSignalingFrame(text: String) {
    try {
      val obj = JSONObject(text)
      val eventType = obj.optString("type")
      if (eventType == "incoming-call") {
        val call = obj.optJSONObject("call") ?: return
        val callId = call.optString("callId")
        val callerName = call.optString("callerDisplayName", "Orca 秘书总机")
        val headline = call.optString("headline", "有重要事项需要你拍板")
        val ringTimeoutMs = call.optLong("ringTimeoutMs", 25_000L)
        if (callId.isNotBlank()) {
          VoiceCallEventHub.emit(
            "onIncomingCall",
            mapOf(
              "callId" to callId,
              "callerName" to callerName,
              "headline" to headline,
              "ringTimeoutMs" to ringTimeoutMs
            )
          )
          // Route through Telecom + CATEGORY_CALL FullScreenIntent (BAL-safe on Android 14-16).
          TelecomCallBridge.presentFromSignaling(
            applicationContext,
            callId,
            callerName,
            headline,
            ringTimeoutMs
          )
        }
      } else if (eventType == "incoming-call-canceled") {
        val callId = obj.optString("callId")
        if (callId.isNotBlank()) {
          VoiceCallEventHub.emit("onIncomingCallDeclined", mapOf("callId" to callId, "reason" to "canceled"))
        }
      }
    } catch (_: Exception) {
    }
  }

  private fun scheduleReconnect() {
    if (stopped) {
      return
    }
    reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
    val delayMs = min(60_000L, 1_500L shl min(reconnectAttempt, 5))
    reconnectAttempt += 1
    VoiceCallEventHub.emit(
      "onSignalingStateChanged",
      mapOf("state" to "reconnecting", "retryDelayMs" to delayMs)
    )
    val task = Runnable { connectSignaling() }
    reconnectRunnable = task
    mainHandler.postDelayed(task, delayMs)
  }

  private fun disconnectSocket() {
    reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
    reconnectRunnable = null
    activeSocket?.close(1000, "service_stop")
    activeSocket = null
  }
}
