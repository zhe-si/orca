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
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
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
 * Lightweight native keep-alive signaling Foreground Service for OnePlus (Android 16 / ColorOS) +
 * Huawei (HarmonyOS 4) without relying on FCM or OEM enterprise push.
 * - Keeps the OkHttp WebSocket 100% inside the native Foreground Service (survives RN JS backgrounding).
 * - Rotates across primary + all fallback candidate URLs (WireGuard 10.66.x + LAN) with 20s ping,
 *   fast per-candidate failover, exponential backoff, and ConnectivityManager network-change reconnect.
 * - Displays truthful live connection status in notification id=41001 and routes incoming calls
 *   through TelecomCallBridge (CATEGORY_CALL + FullScreenIntent).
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
    private const val EXTRA_FALLBACK_URLS = "fallback_urls"
    private const val EXTRA_AUTH_HEADER = "auth_header"
    private const val EXTRA_IN_CALL = "in_call"

    @Volatile
    var currentStateSnapshot: Map<String, Any> = mapOf(
      "state" to "idle",
      "activeUrl" to "",
      "candidateCount" to 0,
      "lastError" to "",
      "connectedAtMs" to 0L
    )
      private set

    fun start(
      context: Context,
      primaryUrl: String,
      fallbackUrl: String?,
      fallbackUrls: List<String>,
      authHeader: String?
    ) {
      val intent = Intent(context, VoiceCallSignalingService::class.java).apply {
        action = ACTION_START
        putExtra(EXTRA_PRIMARY_URL, primaryUrl)
        if (!fallbackUrl.isNullOrBlank()) {
          putExtra(EXTRA_FALLBACK_URL, fallbackUrl)
        }
        if (fallbackUrls.isNotEmpty()) {
          putStringArrayListExtra(EXTRA_FALLBACK_URLS, ArrayList(fallbackUrls))
        }
        if (!authHeader.isNullOrBlank()) {
          putExtra(EXTRA_AUTH_HEADER, authHeader)
        }
      }
      try {
        ContextCompat.startForegroundService(context, intent)
      } catch (e: Exception) {
        val reason = e.message ?: "foreground_start_denied"
        Log.w(TAG, "Unable to start signaling foreground service: $reason")
        updateStaticState("error", "", 0, reason, 0L)
        VoiceCallEventHub.emit(
          "onSignalingStateChanged",
          mapOf("state" to "error", "message" to reason)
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

    private fun updateStaticState(
      state: String,
      activeUrl: String,
      candidateCount: Int,
      lastError: String,
      connectedAtMs: Long
    ) {
      currentStateSnapshot = mapOf(
        "state" to state,
        "activeUrl" to activeUrl,
        "candidateCount" to candidateCount,
        "lastError" to lastError,
        "connectedAtMs" to connectedAtMs
      )
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val client = OkHttpClient.Builder()
    .connectTimeout(6, TimeUnit.SECONDS)
    .pingInterval(20, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .retryOnConnectionFailure(true)
    .build()

  private var candidateUrls: List<String> = emptyList()
  private var authHeader: String = ""
  private var signalingActive = false
  private var isInCall = false
  private var currentUrlIndex = 0
  private var failedInSweep = 0
  private var backoffStep = 0
  private var stopped = false
  private var connectionState = "idle"
  private var activeUrl = ""
  private var lastError = ""
  private var connectedAtMs = 0L
  private var activeSocket: WebSocket? = null
  private var reconnectRunnable: Runnable? = null
  private var networkCallbackRegistered = false

  private val networkCallback = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) {
      mainHandler.post {
        if (!stopped && signalingActive && candidateUrls.isNotEmpty() && connectionState != "connected") {
          Log.i(TAG, "Network available; triggering immediate signaling reconnect")
          backoffStep = 0
          failedInSweep = 0
          connectSignaling()
        }
      }
    }

    override fun onLost(network: Network) {
      mainHandler.post {
        if (!stopped && signalingActive) {
          Log.i(TAG, "Default network lost; signaling will reconnect when network recovers")
        }
      }
    }
  }

  override fun onCreate() {
    super.onCreate()
    registerNetworkMonitor()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        stopped = true
        signalingActive = false
        isInCall = false
        disconnectSocket()
        publishState("idle", "", "")
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_SET_IN_CALL -> {
        val nextInCall = intent.getBooleanExtra(EXTRA_IN_CALL, false)
        isInCall = nextInCall
        if (!nextInCall && !signalingActive) {
          ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
          stopSelf()
          return START_NOT_STICKY
        }
        if (!promoteForeground(nextInCall)) {
          if (signalingActive) {
            // Keep existing foreground signaling service & socket alive; just refresh notification text.
            refreshNotification()
            return START_STICKY
          }
          stopSelf()
          return START_NOT_STICKY
        }
        return if (signalingActive) START_STICKY else START_NOT_STICKY
      }
      else -> {
        stopped = false
        signalingActive = true
        val incomingUrls = collectCandidateUrls(intent)
        val incomingAuth = intent?.getStringExtra(EXTRA_AUTH_HEADER) ?: authHeader
        val nextUrls = if (incomingUrls.isNotEmpty()) incomingUrls else candidateUrls
        val configUnchanged = nextUrls == candidateUrls && incomingAuth == authHeader
        candidateUrls = nextUrls
        authHeader = incomingAuth

        if (!promoteForeground(inCall = isInCall)) {
          signalingActive = false
          stopSelf()
          return START_NOT_STICKY
        }
        if (candidateUrls.isEmpty()) {
          publishState("error", "", "no_signaling_url")
          return START_STICKY
        }
        if (configUnchanged && connectionState == "connected" && activeSocket != null) {
          publishState("connected", activeUrl, "")
          return START_STICKY
        }
        currentUrlIndex = 0
        failedInSweep = 0
        backoffStep = 0
        connectSignaling()
        return START_STICKY
      }
    }
  }

  override fun onDestroy() {
    stopped = true
    signalingActive = false
    isInCall = false
    unregisterNetworkMonitor()
    disconnectSocket()
    publishState("idle", "", "")
    super.onDestroy()
  }

  private fun collectCandidateUrls(intent: Intent?): List<String> {
    if (intent == null) {
      return emptyList()
    }
    val raw = mutableListOf<String>()
    intent.getStringExtra(EXTRA_PRIMARY_URL)?.trim()?.takeIf { it.isNotEmpty() }?.let { raw.add(it) }
    intent.getStringArrayListExtra(EXTRA_FALLBACK_URLS)?.forEach { entry ->
      entry?.trim()?.takeIf { it.isNotEmpty() }?.let { raw.add(it) }
    }
    intent.getStringExtra(EXTRA_FALLBACK_URL)?.trim()?.takeIf { it.isNotEmpty() }?.let { raw.add(it) }
    return raw.distinct()
  }

  private fun registerNetworkMonitor() {
    if (networkCallbackRegistered) {
      return
    }
    try {
      val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
      cm.registerDefaultNetworkCallback(networkCallback)
      networkCallbackRegistered = true
    } catch (e: Exception) {
      Log.w(TAG, "Unable to register network monitor: ${e.message}")
    }
  }

  private fun unregisterNetworkMonitor() {
    if (!networkCallbackRegistered) {
      return
    }
    networkCallbackRegistered = false
    try {
      val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
      cm.unregisterNetworkCallback(networkCallback)
    } catch (_: Exception) {
    }
  }

  private fun hasPermission(permission: String): Boolean {
    return ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED
  }

  private fun resolveForegroundServiceType(inCall: Boolean): Int {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return 0
    }
    if (inCall) {
      var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
        hasPermission(Manifest.permission.RECORD_AUDIO)
      ) {
        type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      }
      return type
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
      if (hasPermission(Manifest.permission.BLUETOOTH_CONNECT)) {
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
      val reason = e.message ?: "security_exception"
      Log.e(TAG, "Foreground service rejected by OS permission check: $reason")
      publishState("error", activeUrl, reason)
      false
    } catch (e: Exception) {
      val isStartBlocked = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        e is ForegroundServiceStartNotAllowedException
      val reason = e.message ?: "foreground_promotion_failed"
      Log.e(TAG, "Foreground promotion failed (startBlocked=$isStartBlocked): $reason")
      publishState("error", activeUrl, reason)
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

  private fun extractHostLabel(url: String): String {
    if (url.isBlank()) {
      return "主机"
    }
    return try {
      Uri.parse(url).host ?: "主机"
    } catch (_: Exception) {
      "主机"
    }
  }

  private fun buildNotification(inCall: Boolean = isInCall): Notification {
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
    val hostLabel = extractHostLabel(activeUrl)
    val (title, text) = when {
      inCall -> "Orca 语音秘书通话中" to "耳机全双工实时通话中"
      connectionState == "connected" ->
        "语音秘书来电待命 · 已连接" to "保活信令长连正常（$hostLabel），重要事项主动致电"
      connectionState == "connecting" ->
        "语音秘书来电待命 · 连接中" to "正在连接主机信令通道（$hostLabel）…"
      connectionState == "reconnecting" ->
        "语音秘书来电待命 · 重连中" to "信令通道中断，正在自动切换候选地址重连…"
      connectionState == "error" ->
        "语音秘书来电待命 · 异常" to "保活信令受限，请检查电池不优化与通知权限"
      else ->
        "语音秘书来电待命 · 重连中" to "等待连接主机信令通道…"
    }
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    return builder
      .setSmallIcon(iconId)
      .setContentTitle(title)
      .setContentText(text)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .apply { if (pendingIntent != null) setContentIntent(pendingIntent) }
      .build()
  }

  private fun refreshNotification() {
    if (!signalingActive && !isInCall) {
      return
    }
    try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      nm.notify(NOTIFICATION_ID, buildNotification(isInCall))
    } catch (_: Exception) {
    }
  }

  private fun publishState(state: String, url: String, errorMsg: String) {
    connectionState = state
    activeUrl = url
    lastError = errorMsg
    if (state == "connected") {
      connectedAtMs = System.currentTimeMillis()
    } else if (state != "connecting") {
      connectedAtMs = 0L
    }
    updateStaticState(state, activeUrl, candidateUrls.size, lastError, connectedAtMs)
    refreshNotification()
    VoiceCallEventHub.emit(
      "onSignalingStateChanged",
      mapOf(
        "state" to state,
        "activeUrl" to activeUrl,
        "candidateCount" to candidateUrls.size,
        "message" to lastError,
        "connectedAtMs" to connectedAtMs
      )
    )
  }

  private fun connectSignaling() {
    if (stopped || candidateUrls.isEmpty()) {
      return
    }
    disconnectSocket()
    val safeIndex = currentUrlIndex % candidateUrls.size
    val targetUrl = candidateUrls[safeIndex]
    val deviceLabel = "${Build.MANUFACTURER ?: ""} ${Build.MODEL ?: ""}".trim().ifEmpty { "Android" }
    val reqBuilder = Request.Builder()
      .url(targetUrl)
      .addHeader("X-Orca-Device-Name", deviceLabel)
    if (authHeader.isNotBlank()) {
      reqBuilder.addHeader("Authorization", authHeader)
    }
    publishState("connecting", targetUrl, "")
    var createdSocket: WebSocket? = null
    createdSocket = client.newWebSocket(
      reqBuilder.build(),
      object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          mainHandler.post {
            if (stopped || webSocket !== activeSocket) {
              return@post
            }
            failedInSweep = 0
            backoffStep = 0
            Log.i(TAG, "Signaling connected to $targetUrl")
            publishState("connected", targetUrl, "")
          }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          mainHandler.post {
            if (stopped || webSocket !== activeSocket) {
              return@post
            }
            handleSignalingFrame(text)
          }
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          mainHandler.post {
            if (stopped || webSocket !== activeSocket) {
              return@post
            }
            activeSocket = null
            Log.w(TAG, "Signaling closed on $targetUrl ($code: $reason)")
            advanceCandidateAndReconnect("closed:$code")
          }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          mainHandler.post {
            if (stopped || webSocket !== activeSocket) {
              return@post
            }
            activeSocket = null
            val detail = t.message ?: "socket_failure"
            Log.w(TAG, "Signaling failure on $targetUrl: $detail")
            advanceCandidateAndReconnect(detail)
          }
        }
      }
    )
    activeSocket = createdSocket
  }

  private fun advanceCandidateAndReconnect(reason: String) {
    if (stopped || candidateUrls.isEmpty()) {
      return
    }
    failedInSweep += 1
    if (candidateUrls.size > 1) {
      currentUrlIndex = (currentUrlIndex + 1) % candidateUrls.size
    }
    val delayMs = if (failedInSweep < candidateUrls.size) {
      // Try remaining candidate addresses rapidly before applying exponential backoff.
      300L
    } else {
      val stepDelay = min(30_000L, 1_500L shl min(backoffStep, 4))
      backoffStep += 1
      stepDelay
    }
    publishState("reconnecting", candidateUrls[currentUrlIndex % candidateUrls.size], reason)
    reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
    val task = Runnable { connectSignaling() }
    reconnectRunnable = task
    mainHandler.postDelayed(task, delayMs)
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

  private fun disconnectSocket() {
    reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
    reconnectRunnable = null
    val previous = activeSocket
    activeSocket = null
    try {
      previous?.close(1000, "service_reconnect")
    } catch (_: Exception) {
    }
  }
}
