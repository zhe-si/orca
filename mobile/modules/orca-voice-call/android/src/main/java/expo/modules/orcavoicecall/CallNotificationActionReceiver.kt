package expo.modules.orcavoicecall

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Handles the Decline button directly from the Android 12-16 CallStyle incoming-call notification
 * without launching any Activity (exempt from notification trampoline restrictions).
 * Strictly validates callId so stale clicks never disrupt a newer superseded call or active call.
 */
class CallNotificationActionReceiver : BroadcastReceiver() {
  companion object {
    fun createDeclineIntent(context: Context, callId: String): Intent {
      return Intent(context.applicationContext, CallNotificationActionReceiver::class.java).apply {
        action = IncomingCallNotificationHelper.ACTION_DECLINE_INCOMING_CALL
        putExtra(IncomingCallNotificationHelper.EXTRA_CALL_ID, callId)
      }
    }
  }

  override fun onReceive(context: Context, intent: Intent?) {
    if (intent?.action != IncomingCallNotificationHelper.ACTION_DECLINE_INCOMING_CALL) {
      return
    }
    val callId = intent.getStringExtra(IncomingCallNotificationHelper.EXTRA_CALL_ID)
    if (callId.isNullOrBlank()) {
      return
    }
    TelecomCallBridge.declineFromNotification(context.applicationContext, callId)
  }
}
