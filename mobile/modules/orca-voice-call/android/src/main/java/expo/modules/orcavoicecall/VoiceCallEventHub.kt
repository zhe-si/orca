package expo.modules.orcavoicecall

import java.util.concurrent.CopyOnWriteArraySet

/**
 * Lightweight thread-safe event hub linking IncomingCallActivity, VoiceCallSignalingService,
 * TelecomCallBridge, AudioRouteGuard, and OrcaVoiceCallModule without leaking Activity refs.
 */
object VoiceCallEventHub {
  interface Listener {
    fun onEvent(name: String, payload: Map<String, Any>)
  }

  private val listeners = CopyOnWriteArraySet<Listener>()

  @Volatile
  var onActivityAnswer: ((callId: String) -> Unit)? = null

  @Volatile
  var onActivityDecline: ((callId: String) -> Unit)? = null

  /** Full metadata for the active incoming call so JS can recover cleanly after background/cold wake. */
  @Volatile
  var pendingIncomingCall: Map<String, Any>? = null
    private set

  fun setPendingIncomingCall(payload: Map<String, Any>) {
    pendingIncomingCall = payload
  }

  fun markPendingCallAnswered(callId: String) {
    val current = pendingIncomingCall ?: return
    if (current["callId"] == callId) {
      pendingIncomingCall = current + ("answered" to true)
    }
  }

  fun clearPendingIncomingCall(callId: String? = null) {
    val current = pendingIncomingCall ?: return
    if (callId == null || current["callId"] == callId) {
      pendingIncomingCall = null
    }
  }

  fun register(listener: Listener) {
    listeners.add(listener)
  }

  fun unregister(listener: Listener) {
    listeners.remove(listener)
  }

  fun emit(name: String, payload: Map<String, Any>) {
    for (listener in listeners) {
      try {
        listener.onEvent(name, payload)
      } catch (_: Exception) {
      }
    }
  }
}
