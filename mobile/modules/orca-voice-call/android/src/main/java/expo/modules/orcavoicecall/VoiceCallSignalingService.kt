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
import android.net.NetworkCapabilities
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
 *   rapid per-sweep candidate failover, exponential backoff, and ConnectivityManager network-switch handling.
 * - Routes incoming-call and incoming-call-canceled frames cleanly through TelecomCallBridge without
 *   echo-disconnecting locally answered calls.
 */
class VoiceCallSignalingService : Service() {
  companion object {
    private const val TAG = "OrcaVoiceSignaling"
    private const val CHANNEL_ID = "orca_voice_signaling_channel"
    private const val NOTIFICATION_ID = 41001
    private const val ACTION_START = "expo.modules.orcavoicecall.ACTION_START_SIGNALING"
    private const val ACTION_STOP = "expo.modules.orcavoicecall.ACTION_STOP_SIGNALING"
    private const val ACTION_SET_IN_CALL = "expo.modules.orcavoicecall.ACTION_SET_IN_CALL"
    private const val ACTION_RECONNECT_NOW = "expo.modules.orcavoicecall.ACTION_RECONNECT_NOW"
    private const val EXTRA_PRIMARY_URL = "primary_url"
    private const val EXTRA_FALLBACK_URL = "fallback_url"
    private const val EXTRA_FALLBACK_URLS = "fallback_urls"
    private const val EXTRA_AUTH_HEADER = "auth_header"
    private const val EXTRA_IN_CALL = "in_call"

    @Volatile
    private var isSignalingRunning = false

    @Volatile
    private var runningInstance: VoiceCallSignalingService? = null

    @Volatile
    var currentStateSnapshot: Map<String, Any> = mapOf(
      "state" to "idle",
      "activeUrl" to "",
      "candidateCount" to 0,
      "lastError" to "",
      "connectedAtMs" to 0L
    )
      private set

    internal data class ReconnectSchedule(
      val nextFailedInSweep: Int,
      val nextBackoffStep: Int,
      val delayMs: Long
    )

    internal fun computeReconnectSchedule(
      failedInSweep: Int,
      candidateCount: Int,
      backoffStep: Int
    ): ReconnectSchedule {
      val nextFailed = failedInSweep + 1
      val safeCandidates = if (candidateCount > 0) candidateCount else 1
      return if (nextFailed < safeCandidates) {
        ReconnectSchedule(
          nextFailedInSweep = nextFailed,
          nextBackoffStep = backoffStep,
          delayMs = 300L
        )
      } else {
        val stepDelay = min(30_000L, 1_500L shl min(backoffStep, 4))
        ReconnectSchedule(
          nextFailedInSweep = 0,
          nextBackoffStep = backoffStep + 1,
          delayMs = stepDelay
        )
      }
    }

    internal fun shouldReconnectImmediately(
      signalingActive: Boolean,
      stopped: Boolean,
      hasCandidates: Boolean,
      connectionState: String,
      hasActiveSocket: Boolean
    ): Boolean {
      if (!signalingActive || stopped || !hasCandidates) {
        return false
      }
      if (connectionState == "connected" && hasActiveSocket) {
        return false
      }
      if (connectionState == "connecting" && hasActiveSocket) {
        return false
      }
      return true
    }

    internal fun shouldReconnectOnValidatedEdge(
      wasValidated: Boolean,
      isValidated: Boolean,
      connectionState: String,
      hasCandidates: Boolean
    ): Boolean {
      if (!isValidated || wasValidated || !hasCandidates) {
        return false
      }
      return connectionState == "reconnecting" || connectionState == "error"
    }

    /**
     * Ordered foreground-service type candidates for an active incoming-call CallStyle notification.
     * On Android 14+, prefers PHONE_CALL | REMOTE_MESSAGING when MANAGE_OWN_CALLS is granted,
     * degrading cleanly to PHONE_CALL then REMOTE_MESSAGING so OEM restrictions never crash.
     */
    internal fun resolveRingingForegroundTypeCandidates(
      sdkInt: Int,
      hasManageOwnCalls: Boolean
    ): List<Int> {
      if (sdkInt < Build.VERSION_CODES.Q) {
        return listOf(0)
      }
      if (sdkInt >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        return if (hasManageOwnCalls) {
          listOf(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or
              ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
          )
        } else {
          listOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
        }
      }
      return if (hasManageOwnCalls) {
        listOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL, 0)
      } else {
        listOf(0)
      }
    }

    /**
     * Ordered foreground-service type candidates for NOTIFICATION_ID (41001).
     * In-call upgrades degrade PHONE_CALL|MICROPHONE -> PHONE_CALL -> standby fallback
     * (REMOTE_MESSAGING on API 34+, 0 on API 29-33) so an active 41002 CallStyle foreground
     * notification can always be swapped back to 41001 before canceling 41002.
     */
    internal fun resolveForegroundTypeCandidates(
      sdkInt: Int,
      inCall: Boolean,
      hasRecordAudio: Boolean,
      allowStandbyFallback: Boolean = true
    ): List<Int> {
      if (sdkInt < Build.VERSION_CODES.Q) {
        return listOf(0)
      }
      val standbyType = if (sdkInt >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
      } else {
        0
      }
      if (!inCall) {
        return listOf(standbyType)
      }
      val candidates = mutableListOf<Int>()
      if (sdkInt >= Build.VERSION_CODES.R && hasRecordAudio) {
        candidates.add(
          ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        )
      }
      candidates.add(ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
      if (allowStandbyFallback) {
        candidates.add(standbyType)
      }
      return candidates.distinct()
    }

    /**
     * When the service is already running in-process, prefer startService() for credential/config
     * refreshes so skipping startForeground() during an active ring never violates the API 26-28
     * 5-second startForegroundService() contract.
     */
    internal fun shouldPreferStartServiceOverForegroundStart(
      hasRunningInstance: Boolean,
      isSignalingRunning: Boolean
    ): Boolean = hasRunningInstance && isSignalingRunning

    /** Prevents a late cleanup from an older superseded call from tearing down a newer ring. */
    internal fun shouldEndRingingForCallId(
      activeRingingCallId: String?,
      targetCallId: String?
    ): Boolean {
      if (activeRingingCallId == null) {
        return false
      }
      if (targetCallId.isNullOrBlank()) {
        return true
      }
      return activeRingingCallId == targetCallId
    }

    /**
     * Promotes the CallStyle incoming-call notification onto the running foreground service
     * without overwriting START_REDELIVER_INTENT credentials.
     * On the main thread, returns true only if startForeground succeeded (caller runs fallback).
     * Off the main thread, posts a single main-thread promotion + fallback attempt and returns true
     * so notification 41002 is never emitted twice.
     */
    fun enterRinging(
      context: Context,
      callId: String,
      callerName: String,
      headline: String,
      onFallbackNotify: (() -> Unit)? = null
    ): Boolean {
      val svc = runningInstance ?: return false
      if (callId.isBlank() || svc.stopped) {
        return false
      }
      if (Looper.myLooper() == Looper.getMainLooper()) {
        return svc.promoteRingingForeground(callId, callerName, headline)
      }
      svc.mainHandler.post {
        if (!TelecomCallBridge.isCallStillRinging(callId)) {
          return@post
        }
        val promoted = if (!svc.stopped) {
          svc.promoteRingingForeground(callId, callerName, headline)
        } else {
          false
        }
        if (!promoted) {
          onFallbackNotify?.invoke()
        }
      }
      return true
    }

    /**
     * Restores the standby keep-alive notification (41001) before removing the ringing CallStyle
     * notification (41002) so the foreground service stays alive across Android 14-16 transitions.
     */
    fun exitRinging(context: Context, callId: String?) {
      val svc = runningInstance ?: return
      if (Looper.myLooper() == Looper.getMainLooper()) {
        svc.endRingingForeground(callId)
      } else {
        svc.mainHandler.post { svc.endRingingForeground(callId) }
      }
    }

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
        if (shouldPreferStartServiceOverForegroundStart(runningInstance != null, isSignalingRunning)) {
          try {
            context.startService(intent)
            return
          } catch (e: IllegalStateException) {
            Log.w(TAG, "startService refresh rejected while backgrounded; falling back to startForegroundService: ${e.message}")
          }
        }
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

    fun reconnectNow(context: Context): Boolean {
      if (!isSignalingRunning) {
        return false
      }
      val intent = Intent(context, VoiceCallSignalingService::class.java).apply {
        action = ACTION_RECONNECT_NOW
      }
      return try {
        context.startService(intent)
        true
      } catch (e: Exception) {
        Log.w(TAG, "reconnectNow skipped: ${e.message}")
        false
      }
    }

    fun stop(context: Context) {
      isSignalingRunning = false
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
  private var foregroundPromoted = false
  private var isInCall = false
  private var ringingCallId: String? = null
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
  private var activeNetwork: Network? = null
  private var activeNetworkValidated = false

  private fun isNetworkCurrentlyValidated(network: Network): Boolean {
    return runCatching {
      val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      cm?.getNetworkCapabilities(network)
        ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
    }.getOrDefault(false)
  }

  private val networkCallback = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) {
      mainHandler.post {
        if (stopped || !signalingActive) {
          return@post
        }
        val previous = activeNetwork
        activeNetwork = network
        if (previous == null) {
          // Initialize from current capability so registering on an already-validated network never causes a false edge storm.
          activeNetworkValidated = isNetworkCurrentlyValidated(network)
          // Initial registration or network recovery after onLost: reset backoff & retry primary URL immediately if not connected/connecting.
          if (
            shouldReconnectImmediately(
              signalingActive = signalingActive,
              stopped = stopped,
              hasCandidates = candidateUrls.isNotEmpty(),
              connectionState = connectionState,
              hasActiveSocket = activeSocket != null
            )
          ) {
            resetBackoffAndReconnectNow()
          }
          return@post
        }
        if (previous != network) {
          // Real network switch (Wi-Fi <-> 5G / WireGuard): reset validated edge state and reconnect immediately.
          activeNetworkValidated = isNetworkCurrentlyValidated(network)
          Log.i(TAG, "Default network switched; reconnecting signaling immediately")
          if (candidateUrls.isNotEmpty()) {
            resetBackoffAndReconnectNow()
          }
        } else if (
          shouldReconnectImmediately(
            signalingActive = signalingActive,
            stopped = stopped,
            hasCandidates = candidateUrls.isNotEmpty(),
            connectionState = connectionState,
            hasActiveSocket = activeSocket != null
          )
        ) {
          resetBackoffAndReconnectNow()
        }
      }
    }

    override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
      val isValidated =
        networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
      mainHandler.post {
        if (stopped || !signalingActive || activeNetwork != network) {
          return@post
        }
        val shouldReconnect = shouldReconnectOnValidatedEdge(
          wasValidated = activeNetworkValidated,
          isValidated = isValidated,
          connectionState = connectionState,
          hasCandidates = candidateUrls.isNotEmpty()
        )
        activeNetworkValidated = isValidated
        if (shouldReconnect) {
          Log.i(
            TAG,
            "Network transitioned to validated while $connectionState; reconnecting signaling immediately"
          )
          resetBackoffAndReconnectNow()
        }
      }
    }

    override fun onLost(network: Network) {
      mainHandler.post {
        if (stopped || !signalingActive) {
          return@post
        }
        if (activeNetwork == network) {
          activeNetwork = null
          activeNetworkValidated = false
          Log.i(TAG, "Active network lost; closing dead signaling socket")
          disconnectSocket()
          publishState("reconnecting", activeUrl, "network_lost")
        }
      }
    }
  }

  override fun onCreate() {
    super.onCreate()
    runningInstance = this
    registerNetworkMonitor()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        stopped = true
        signalingActive = false
        isSignalingRunning = false
        foregroundPromoted = false
        isInCall = false
        ringingCallId = null
        activeNetwork = null
        activeNetworkValidated = false
        IncomingCallNotificationHelper.releaseShortWakeLock()
        cancelRingingNotificationDirect()
        disconnectSocket()
        mainHandler.removeCallbacksAndMessages(null)
        publishState("idle", "", "")
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_RECONNECT_NOW -> {
        if (!signalingActive) {
          stopSelf(startId)
          return START_NOT_STICKY
        }
        if (stopped || candidateUrls.isEmpty()) {
          return START_REDELIVER_INTENT
        }
        if (
          shouldReconnectImmediately(
            signalingActive = signalingActive,
            stopped = stopped,
            hasCandidates = candidateUrls.isNotEmpty(),
            connectionState = connectionState,
            hasActiveSocket = activeSocket != null
          )
        ) {
          Log.i(TAG, "Foreground/settings return requested immediate signaling reconnect")
          resetBackoffAndReconnectNow()
        }
        return START_REDELIVER_INTENT
      }
      ACTION_SET_IN_CALL -> {
        val nextInCall = intent.getBooleanExtra(EXTRA_IN_CALL, false)
        isInCall = nextInCall
        if (nextInCall) {
          ringingCallId = null
          IncomingCallNotificationHelper.releaseShortWakeLock()
        } else if (ringingCallId != null) {
          // Preserve active incoming-call CallStyle foreground notification when clearing a prior call.
          return if (signalingActive) START_REDELIVER_INTENT else START_NOT_STICKY
        }
        if (!nextInCall && !signalingActive) {
          foregroundPromoted = false
          cancelRingingNotificationDirect()
          ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
          stopSelf(startId)
          return START_NOT_STICKY
        }
        if (!promoteForeground(nextInCall, publishErrorOnFailure = false)) {
          if (signalingActive) {
            // Keep existing foreground signaling service & healthy socket untouched; only refresh notification.
            refreshNotification()
            if (nextInCall) {
              cancelRingingNotificationDirect()
            }
            return START_REDELIVER_INTENT
          }
          stopSelf(startId)
          return START_NOT_STICKY
        }
        if (nextInCall) {
          cancelRingingNotificationDirect()
        }
        return if (signalingActive) START_REDELIVER_INTENT else START_NOT_STICKY
      }
      else -> {
        stopped = false
        val incomingUrls = collectCandidateUrls(intent)
        val incomingAuth = intent?.getStringExtra(EXTRA_AUTH_HEADER) ?: authHeader
        val nextUrls = if (incomingUrls.isNotEmpty()) incomingUrls else candidateUrls
        if (nextUrls.isEmpty()) {
          // Empty restart without credentials: exit cleanly instead of leaving a permanent error notification.
          signalingActive = false
          isSignalingRunning = false
          foregroundPromoted = false
          disconnectSocket()
          publishState("idle", "", "")
          ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
          stopSelf()
          return START_NOT_STICKY
        }

        signalingActive = true
        isSignalingRunning = true
        val configUnchanged = nextUrls == candidateUrls && incomingAuth == authHeader
        candidateUrls = nextUrls
        authHeader = incomingAuth

        if (ringingCallId == null) {
          if (!promoteForeground(inCall = isInCall, publishErrorOnFailure = !foregroundPromoted)) {
            if (!foregroundPromoted) {
              signalingActive = false
              isSignalingRunning = false
              stopSelf()
              return START_NOT_STICKY
            }
            // Already promoted as foreground service: keep running and refresh notification.
            refreshNotification()
          }
        }
        if (configUnchanged && activeSocket != null) {
          if (connectionState == "connected") {
            publishState("connected", activeUrl, "")
            return START_REDELIVER_INTENT
          }
          if (connectionState == "connecting") {
            return START_REDELIVER_INTENT
          }
        }
        resetBackoffAndReconnectNow()
        return START_REDELIVER_INTENT
      }
    }
  }

  override fun onDestroy() {
    stopped = true
    signalingActive = false
    isSignalingRunning = false
    foregroundPromoted = false
    isInCall = false
    ringingCallId = null
    if (runningInstance === this) {
      runningInstance = null
    }
    activeNetwork = null
    activeNetworkValidated = false
    IncomingCallNotificationHelper.releaseShortWakeLock()
    cancelRingingNotificationDirect()
    unregisterNetworkMonitor()
    disconnectSocket()
    mainHandler.removeCallbacksAndMessages(null)
    try {
      client.dispatcher.executorService.shutdown()
      client.connectionPool.evictAll()
    } catch (_: Exception) {
    }
    publishState("idle", "", "")
    super.onDestroy()
  }

  private fun resetBackoffAndReconnectNow() {
    reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
    reconnectRunnable = null
    currentUrlIndex = 0
    failedInSweep = 0
    backoffStep = 0
    connectSignaling()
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

  private fun promoteForeground(inCall: Boolean, publishErrorOnFailure: Boolean): Boolean {
    ensureNotificationChannel()
    val notification = buildNotification(inCall)
    val candidates = resolveForegroundTypeCandidates(
      sdkInt = Build.VERSION.SDK_INT,
      inCall = inCall,
      hasRecordAudio = hasPermission(Manifest.permission.RECORD_AUDIO),
      allowStandbyFallback = true
    )
    var lastError: Exception? = null
    for (type in candidates) {
      try {
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
        foregroundPromoted = true
        return true
      } catch (e: Exception) {
        lastError = e
        Log.w(TAG, "Foreground promotion failed (inCall=$inCall, fgsType=$type): ${e.message}")
      }
    }
    val err = lastError
    val isStartBlocked = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
      err is ForegroundServiceStartNotAllowedException
    val reason = err?.message ?: if (err is SecurityException) "security_exception" else "foreground_promotion_failed"
    Log.e(TAG, "Foreground promotion failed across all candidates (inCall=$inCall, startBlocked=$isStartBlocked): $reason")
    if (publishErrorOnFailure) {
      publishState("error", activeUrl, reason)
    }
    return false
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
      "栗子来电待命",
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
      inCall -> "栗子通话中" to "耳机全双工实时通话中"
      connectionState == "connected" ->
        "栗子来电待命 · 已连接" to "已连上主机（$hostLabel），重要事项主动致电"
      connectionState == "connecting" ->
        "栗子来电待命 · 连接中" to "正在连接主机来电通道（$hostLabel）…"
      connectionState == "reconnecting" ->
        "栗子来电待命 · 重连中" to "连接已断开，正在自动切换候选地址重连…"
      connectionState == "error" ->
        "栗子来电待命 · 异常" to "后台来电保活受限，请检查电池不优化与通知权限"
      else ->
        "栗子来电待命 · 未连接" to "等待连接主机来电通道…"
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

  private fun cancelRingingNotificationDirect() {
    runCatching {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(IncomingCallNotificationHelper.RING_NOTIFICATION_ID)
    }
  }

  private fun promoteRingingForeground(
    callId: String,
    callerName: String,
    headline: String
  ): Boolean {
    if (stopped || callId.isBlank()) {
      return false
    }
    val notification = runCatching {
      IncomingCallNotificationHelper.buildIncomingCallNotification(
        this,
        callId,
        callerName,
        headline
      )
    }.getOrElse { err ->
      Log.w(TAG, "Unable to build CallStyle notification (callId=$callId): ${err.message}")
      return false
    }
    val candidates = resolveRingingForegroundTypeCandidates(
      sdkInt = Build.VERSION.SDK_INT,
      hasManageOwnCalls = hasPermission(Manifest.permission.MANAGE_OWN_CALLS)
    )
    for (type in candidates) {
      try {
        ServiceCompat.startForeground(
          this,
          IncomingCallNotificationHelper.RING_NOTIFICATION_ID,
          notification,
          type
        )
        foregroundPromoted = true
        ringingCallId = callId
        // Hide standby 41001 while 41002 CallStyle is the active foreground notification.
        runCatching {
          val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
          nm?.cancel(NOTIFICATION_ID)
        }
        Log.i(TAG, "Promoted CallStyle ringing foreground notification (callId=$callId, fgsType=$type)")
        return true
      } catch (e: Exception) {
        Log.w(TAG, "Ringing foreground promotion failed for fgsType=$type: ${e.message}")
      }
    }
    return false
  }

  private fun endRingingForeground(callId: String?) {
    if (!shouldEndRingingForCallId(ringingCallId, callId)) {
      return
    }
    ringingCallId = null
    IncomingCallNotificationHelper.releaseShortWakeLock()
    if (signalingActive || isInCall) {
      // Restore standby/in-call 41001 foreground notification FIRST before canceling 41002.
      promoteForeground(inCall = isInCall, publishErrorOnFailure = false)
      cancelRingingNotificationDirect()
    } else {
      foregroundPromoted = false
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      cancelRingingNotificationDirect()
      stopSelf()
    }
  }

  private fun refreshNotification() {
    if ((!signalingActive && !isInCall) || ringingCallId != null) {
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
    val request = try {
      Request.Builder()
        .url(targetUrl)
        .addHeader("X-Orca-Device-Name", deviceLabel)
        .apply {
          if (authHeader.isNotBlank()) {
            addHeader("Authorization", authHeader)
          }
        }
        .build()
    } catch (e: IllegalArgumentException) {
      Log.w(TAG, "Skipping malformed signaling URL $targetUrl: ${e.message}")
      advanceCandidateAndReconnect("invalid_url")
      return
    }
    publishState("connecting", targetUrl, "")
    var createdSocket: WebSocket? = null
    createdSocket = client.newWebSocket(
      request,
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
    if (candidateUrls.size > 1) {
      currentUrlIndex = (currentUrlIndex + 1) % candidateUrls.size
    }
    val schedule = computeReconnectSchedule(
      failedInSweep = failedInSweep,
      candidateCount = candidateUrls.size,
      backoffStep = backoffStep
    )
    failedInSweep = schedule.nextFailedInSweep
    backoffStep = schedule.nextBackoffStep
    val delayMs = schedule.delayMs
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
        val callerName = call.optString("callerDisplayName", "栗子")
        val headline = call.optString("headline", "有重要事项需要你拍板")
        val greeting = call.optString("greeting", "")
        val ringTimeoutMs = call.optLong("ringTimeoutMs", 25_000L)
        val targetJson = call.optJSONObject("target")?.toString() ?: "{}"
        val createdAtMs = call.optLong("createdAt", System.currentTimeMillis())
        if (callId.isNotBlank()) {
          val payload = mapOf<String, Any>(
            "callId" to callId,
            "callerName" to callerName,
            "headline" to headline,
            "greeting" to greeting,
            "ringTimeoutMs" to ringTimeoutMs,
            "targetJson" to targetJson,
            "answered" to false,
            "createdAtMs" to createdAtMs
          )
          VoiceCallEventHub.setPendingIncomingCall(payload)
          VoiceCallEventHub.emit("onIncomingCall", payload)
          // Route through CallStyle PHONE_CALL FGS + WakeLock + BAL-safe direct launch + Telecom.
          TelecomCallBridge.presentFromSignaling(
            applicationContext,
            callId,
            callerName,
            headline,
            ringTimeoutMs,
            onPromoteRingingForeground = {
              promoteRingingForeground(callId, callerName, headline)
            }
          )
        }
      } else if (eventType == "incoming-call-canceled") {
        val callId = obj.optString("callId")
        val reason = obj.optString("reason", "canceled")
        if (callId.isNotBlank()) {
          // Cancels native ring only if not answered locally; emits onIncomingCallCanceled (never onIncomingCallDeclined).
          TelecomCallBridge.cancelFromSignaling(applicationContext, callId, reason)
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
