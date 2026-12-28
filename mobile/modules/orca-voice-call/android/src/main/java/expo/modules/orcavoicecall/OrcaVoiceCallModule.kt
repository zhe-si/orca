package expo.modules.orcavoicecall

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class OrcaVoiceCallModule : Module() {
  private var routeGuard: AudioRouteGuard? = null
  private var telecomBridge: TelecomCallBridge? = null

  private val hubListener = object : VoiceCallEventHub.Listener {
    override fun onEvent(name: String, payload: Map<String, Any>) {
      sendEvent(name, payload)
    }
  }

  private fun ensureControllers(): Pair<AudioRouteGuard, TelecomCallBridge>? {
    val ctx = appContext.reactContext?.applicationContext ?: return null
    val existingBridge = telecomBridge ?: TelecomCallBridge.peekSharedInstance()?.also {
      telecomBridge = it
      routeGuard = it.routeGuard
    }
    if (existingBridge != null) {
      return existingBridge.routeGuard to existingBridge
    }
    val guard = routeGuard ?: AudioRouteGuard(
      context = ctx,
      onAntiSpeakerphoneTriggered = { reason, deviceName ->
        sendEvent(
          "onAudioRouteGuarded",
          mapOf("reason" to reason, "deviceName" to deviceName, "paused" to true)
        )
      },
      onRouteChanged = { hasHeadset, deviceName ->
        sendEvent(
          "onAudioRouteChanged",
          mapOf("hasHeadset" to hasHeadset, "deviceName" to deviceName)
        )
      }
    ).also {
      it.start()
      routeGuard = it
    }
    val bridge = TelecomCallBridge(ctx, guard).also {
      telecomBridge = it
    }
    return guard to bridge
  }

  override fun definition() = ModuleDefinition {
    Name("OrcaVoiceCall")

    OnCreate {
      VoiceCallEventHub.register(hubListener)
      ensureControllers()
    }

    OnDestroy {
      VoiceCallEventHub.unregister(hubListener)
      val bridge = telecomBridge
      if (bridge == null || !bridge.hasActiveCall()) {
        TelecomCallBridge.clearSharedInstance(bridge)
        routeGuard?.stop()
      }
      routeGuard = null
      telecomBridge = null
    }

    Function("registerTelecom") {
      ensureControllers()?.second?.registerTelecom() ?: false
    }

    Function("presentIncomingCall") {
      callId: String,
      callerName: String,
      headline: String,
      ringTimeoutMs: Double ->
      ensureControllers()?.second?.presentIncomingCall(
        callId,
        callerName,
        headline,
        ringTimeoutMs.toLong()
      ) ?: false
    }

    Function("answerCall") { callId: String ->
      ensureControllers()?.second?.answerCall(callId) ?: false
    }

    Function("declineCall") { callId: String ->
      ensureControllers()?.second?.declineCall(callId) ?: false
    }

    Function("endCall") { callId: String ->
      ensureControllers()?.second?.endCall(callId) ?: false
    }

    Function("startSignalingService") { config: Map<String, Any?> ->
      val ctx = appContext.reactContext?.applicationContext ?: return@Function false
      val primaryUrl = config["primaryUrl"] as? String ?: return@Function false
      val fallbackUrl = config["fallbackUrl"] as? String
      val rawFallbackUrls = config["fallbackUrls"] as? List<*>
      val fallbackUrls = rawFallbackUrls?.mapNotNull { (it as? String)?.trim()?.takeIf(String::isNotEmpty) }
        ?: emptyList()
      val authHeader = config["authHeader"] as? String
      VoiceCallSignalingService.start(ctx, primaryUrl, fallbackUrl, fallbackUrls, authHeader)
      true
    }

    Function("getSignalingState") {
      VoiceCallSignalingService.currentStateSnapshot
    }

    Function("getPendingIncomingCall") {
      VoiceCallEventHub.pendingIncomingCall
    }

    Function("clearPendingIncomingCall") { callId: String ->
      VoiceCallEventHub.clearPendingIncomingCall(callId)
      true
    }

    Function("stopSignalingService") {
      val ctx = appContext.reactContext?.applicationContext ?: return@Function false
      VoiceCallSignalingService.stop(ctx)
      true
    }

    Function("reconnectSignalingNow") {
      val ctx = appContext.reactContext?.applicationContext ?: return@Function false
      VoiceCallSignalingService.reconnectNow(ctx)
    }

    Function("setCallAudioActive") { active: Boolean ->
      val pair = ensureControllers() ?: return@Function false
      pair.first.setCallAudioActive(active)
      appContext.reactContext?.applicationContext?.let {
        VoiceCallSignalingService.setInCall(it, active)
      }
      true
    }

    Function("allowSpeakerphoneOverride") { allow: Boolean ->
      val pair = ensureControllers() ?: return@Function false
      pair.first.setSpeakerphoneOverride(allow)
      true
    }

    Function("getAudioRouteState") {
      ensureControllers()?.first?.getStateMap() ?: mapOf(
        "hasHeadset" to false,
        "activeDeviceName" to "speaker",
        "antiSpeakerphoneActive" to false,
        "speakerOverride" to false
      )
    }

    Function("getOemPermissionStatus") {
      val ctx = appContext.reactContext?.applicationContext ?: return@Function emptyMap<String, Any>()
      OemPermissionNavigator.getStatus(ctx)
    }

    Function("requestIgnoreBatteryOptimizations") {
      val ctx = appContext.reactContext?.applicationContext ?: return@Function false
      OemPermissionNavigator.requestIgnoreBatteryOptimizations(ctx)
    }

    Function("openNotificationSettings") {
      val ctx = appContext.reactContext?.applicationContext ?: return@Function false
      OemPermissionNavigator.openNotificationSettings(ctx)
    }

    Function("openFullScreenIntentSettings") {
      val ctx = appContext.reactContext?.applicationContext ?: return@Function false
      OemPermissionNavigator.openFullScreenIntentSettings(ctx)
    }

    Function("openOemBackgroundSettings") { step: String? ->
      val ctx = appContext.reactContext?.applicationContext ?: return@Function mapOf(
        "launched" to false,
        "direct" to false,
        "copiedKeyword" to ""
      )
      OemPermissionNavigator.openOemBackgroundSettings(ctx, step ?: "primary")
    }

    Function("openOemPermissionSetting") { key: String ->
      val ctx = appContext.reactContext?.applicationContext ?: return@Function false
      OemPermissionNavigator.openSetting(ctx, key)
    }

    Events(
      "onIncomingCall",
      "onIncomingCallAnswered",
      "onIncomingCallCanceled",
      "onIncomingCallDeclined",
      "onCallDisconnected",
      "onAudioRouteGuarded",
      "onAudioRouteChanged",
      "onSignalingStateChanged",
      "onAssistantWake"
    )
  }
}
