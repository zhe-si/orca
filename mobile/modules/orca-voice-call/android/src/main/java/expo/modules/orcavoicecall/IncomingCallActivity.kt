package expo.modules.orcavoicecall

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Lock-screen compatible FullScreenIntent incoming call card for OnePlus (Android 16)
 * and Huawei (HarmonyOS 4 / Android 10). Auto-dismisses when canceled, declined, or answered
 * via Bluetooth headset.
 */
class IncomingCallActivity : Activity() {
  companion object {
    const val EXTRA_CALL_ID = "call_id"
    const val EXTRA_CALLER_NAME = "caller_name"
    const val EXTRA_HEADLINE = "headline"

    fun createIntent(
      context: Context,
      callId: String,
      callerName: String,
      headline: String
    ): Intent {
      return Intent(context, IncomingCallActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
        putExtra(EXTRA_CALL_ID, callId)
        putExtra(EXTRA_CALLER_NAME, callerName)
        putExtra(EXTRA_HEADLINE, headline)
      }
    }
  }

  private var callId: String = ""

  private val callEventListener = object : VoiceCallEventHub.Listener {
    override fun onEvent(name: String, payload: Map<String, Any>) {
      if (
        name != "onIncomingCallCanceled" &&
        name != "onIncomingCallDeclined" &&
        name != "onIncomingCallAnswered" &&
        name != "onCallDisconnected"
      ) {
        return
      }
      val eventCallId = payload["callId"] as? String ?: return
      if (eventCallId == callId) {
        runOnUiThread {
          if (!isFinishing) {
            finishAndRemoveTask()
          }
        }
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    configureLockScreenWindow()

    callId = intent.getStringExtra(EXTRA_CALL_ID) ?: ""
    val callerName = intent.getStringExtra(EXTRA_CALLER_NAME) ?: "Orca 秘书总机"
    val headline = intent.getStringExtra(EXTRA_HEADLINE) ?: "有重要事项需要你拍板"

    VoiceCallEventHub.register(callEventListener)
    // If ring was already canceled/answered before Activity finished starting, close cleanly.
    val pending = VoiceCallEventHub.pendingIncomingCall
    if (callId.isNotBlank() && pending != null && pending["callId"] == callId && pending["answered"] == true) {
      finishAndRemoveTask()
      return
    }

    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      setBackgroundColor(Color.parseColor("#111214"))
      setPadding(64, 120, 64, 120)
    }

    val badgeView = TextView(this).apply {
      text = "ORCA VOICE SECRETARY"
      setTextColor(Color.parseColor("#22C55E"))
      textSize = 12f
      typeface = Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER
    }

    val callerView = TextView(this).apply {
      text = callerName
      setTextColor(Color.WHITE)
      textSize = 28f
      typeface = Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER
      setPadding(0, 28, 0, 16)
    }

    val headlineView = TextView(this).apply {
      text = headline
      setTextColor(Color.parseColor("#CBD5E1"))
      textSize = 16f
      gravity = Gravity.CENTER
      setPadding(0, 0, 0, 96)
    }

    val buttonRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
    }

    val declineBtn = Button(this).apply {
      text = "挂断"
      setBackgroundColor(Color.parseColor("#DC2626"))
      setTextColor(Color.WHITE)
      setPadding(56, 28, 56, 28)
      setOnClickListener {
        VoiceCallEventHub.onActivityDecline?.invoke(callId)
        finishAndRemoveTask()
      }
    }

    val spacer = TextView(this).apply {
      text = "    "
    }

    val answerBtn = Button(this).apply {
      text = "接听"
      setBackgroundColor(Color.parseColor("#16A34A"))
      setTextColor(Color.WHITE)
      setPadding(56, 28, 56, 28)
      setOnClickListener {
        dismissKeyguardIfNeeded()
        VoiceCallEventHub.markPendingCallAnswered(callId)
        VoiceCallEventHub.onActivityAnswer?.invoke(callId)
        launchMainApp()
        finishAndRemoveTask()
      }
    }

    buttonRow.addView(declineBtn)
    buttonRow.addView(spacer)
    buttonRow.addView(answerBtn)

    root.addView(badgeView)
    root.addView(callerView)
    root.addView(headlineView)
    root.addView(buttonRow)
    setContentView(root)
  }

  override fun onDestroy() {
    VoiceCallEventHub.unregister(callEventListener)
    super.onDestroy()
  }

  private fun configureLockScreenWindow() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setShowWhenLocked(true)
      setTurnScreenOn(true)
    } else {
      @Suppress("DEPRECATION")
      window.addFlags(
        WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
          WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
      )
    }
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
  }

  private fun dismissKeyguardIfNeeded() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      km?.requestDismissKeyguard(this, null)
    }
  }

  private fun launchMainApp() {
    val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return
    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    launch.putExtra(EXTRA_CALL_ID, callId)
    startActivity(launch)
  }
}
