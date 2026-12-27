package expo.modules.orcavoicecall

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService

/**
 * Zero-power Android VoiceInteractionService enabling optional headset long-press
 * assistant mapping directly into Orca's real-time voice secretary call.
 */
class VoiceSecretaryInteractionService : VoiceInteractionService()

class VoiceSecretarySessionService : VoiceInteractionSessionService() {
  override fun onNewSession(args: Bundle?): VoiceInteractionSession {
    return VoiceSecretarySession(this)
  }
}

private class VoiceSecretarySession(
  private val serviceContext: VoiceSecretarySessionService
) : VoiceInteractionSession(serviceContext) {
  override fun onShow(args: Bundle?, showFlags: Int) {
    super.onShow(args, showFlags)
    VoiceCallEventHub.emit("onAssistantWake", mapOf("source" to "voice_interaction"))
    val deepLink = Intent(Intent.ACTION_VIEW, Uri.parse("orca://voice-secretary/call")).apply {
      setPackage(serviceContext.packageName)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    try {
      serviceContext.startActivity(deepLink)
    } catch (_: Exception) {
      val launch = serviceContext.packageManager.getLaunchIntentForPackage(serviceContext.packageName)
      if (launch != null) {
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        serviceContext.startActivity(launch)
      }
    }
    hide()
  }
}
