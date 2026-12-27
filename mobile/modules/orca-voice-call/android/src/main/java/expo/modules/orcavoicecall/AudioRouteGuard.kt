package expo.modules.orcavoicecall

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log

/**
 * Native millisecond-level anti-speakerphone safety valve:
 * listens to both ACTION_AUDIO_BECOMING_NOISY and AudioDeviceCallback.
 * The instant a Bluetooth/wired headset disconnects during an active voice call
 * (without explicit speakerphone override), triggers native mute/flush and notifies JS.
 */
class AudioRouteGuard(
  private val context: Context,
  private val onAntiSpeakerphoneTriggered: (reason: String, deviceName: String) -> Unit,
  private val onRouteChanged: (hasHeadset: Boolean, deviceName: String) -> Unit
) {
  companion object {
    private const val TAG = "OrcaAudioRouteGuard"
  }

  private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private val mainHandler = Handler(Looper.getMainLooper())
  private var registered = false

  @Volatile
  var callAudioActive = false
    private set

  @Volatile
  var speakerOverride = false
    private set

  @Volatile
  var antiSpeakerphoneActive = false
    private set

  private var deviceCallback: AudioDeviceCallback? = null

  private val noisyReceiver = object : BroadcastReceiver() {
    override fun onReceive(ctx: Context?, intent: Intent?) {
      if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
        handlePotentialSpeakerFallback("becoming_noisy")
      }
    }
  }

  fun start() {
    if (registered) {
      return
    }
    registered = true
    val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      @Suppress("DEPRECATION")
      context.registerReceiver(noisyReceiver, filter)
    }

    val callback = object : AudioDeviceCallback() {
      override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
        if (callAudioActive) {
          routeToPreferredHeadset()
        }
        val headset = findPreferredHeadset()
        if (headset != null) {
          antiSpeakerphoneActive = false
        }
        onRouteChanged(headset != null, describeDevice(headset))
      }

      override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
        val removedHeadset = removedDevices.any { isHeadsetType(it.type) }
        if (removedHeadset) {
          handlePotentialSpeakerFallback("headset_disconnected")
        } else {
          val headset = findPreferredHeadset()
          onRouteChanged(headset != null, describeDevice(headset))
        }
      }
    }
    deviceCallback = callback
    audioManager.registerAudioDeviceCallback(callback, mainHandler)
  }

  fun stop() {
    if (!registered) {
      return
    }
    registered = false
    callAudioActive = false
    antiSpeakerphoneActive = false
    try {
      context.unregisterReceiver(noisyReceiver)
    } catch (_: Exception) {
    }
    deviceCallback?.let {
      try {
        audioManager.unregisterAudioDeviceCallback(it)
      } catch (_: Exception) {
      }
    }
    deviceCallback = null
    clearCommunicationDevice()
  }

  fun setCallAudioActive(active: Boolean) {
    callAudioActive = active
    if (active) {
      speakerOverride = false
      antiSpeakerphoneActive = false
      routeToPreferredHeadset()
    } else {
      antiSpeakerphoneActive = false
      clearCommunicationDevice()
    }
  }

  fun setSpeakerphoneOverride(allow: Boolean) {
    speakerOverride = allow
    if (allow) {
      antiSpeakerphoneActive = false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val speaker = audioManager.availableCommunicationDevices.firstOrNull {
          it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        }
        if (speaker != null) {
          try {
            audioManager.setCommunicationDevice(speaker)
          } catch (e: Exception) {
            Log.w(TAG, "setCommunicationDevice(speaker) failed: ${e.message}")
          }
        }
      } else {
        @Suppress("DEPRECATION")
        audioManager.isSpeakerphoneOn = true
      }
    } else if (callAudioActive) {
      routeToPreferredHeadset()
    }
  }

  fun getStateMap(): Map<String, Any> {
    val headset = findPreferredHeadset()
    return mapOf(
      "hasHeadset" to (headset != null),
      "activeDeviceName" to describeDevice(headset),
      "antiSpeakerphoneActive" to antiSpeakerphoneActive,
      "speakerOverride" to speakerOverride
    )
  }

  private fun handlePotentialSpeakerFallback(reason: String) {
    val remainingHeadset = findPreferredHeadset()
    onRouteChanged(remainingHeadset != null, describeDevice(remainingHeadset))
    if (!callAudioActive || speakerOverride || remainingHeadset != null) {
      return
    }
    antiSpeakerphoneActive = true
    silenceTwoWayAudioEngine()
    onAntiSpeakerphoneTriggered(reason, "speaker")
  }

  private fun routeToPreferredHeadset() {
    val headset = findPreferredHeadset() ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      try {
        audioManager.setCommunicationDevice(headset)
      } catch (e: Exception) {
        Log.w(TAG, "setCommunicationDevice(headset) failed: ${e.message}")
      }
    } else {
      @Suppress("DEPRECATION")
      if (isBluetoothHeadsetType(headset.type)) {
        try {
          audioManager.startBluetoothSco()
          audioManager.isBluetoothScoOn = true
        } catch (e: Exception) {
          Log.w(TAG, "startBluetoothSco failed: ${e.message}")
        }
      }
      @Suppress("DEPRECATION")
      audioManager.isSpeakerphoneOn = false
    }
  }

  private fun clearCommunicationDevice() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      try {
        audioManager.clearCommunicationDevice()
      } catch (_: Exception) {
      }
    } else {
      @Suppress("DEPRECATION")
      try {
        audioManager.stopBluetoothSco()
        audioManager.isBluetoothScoOn = false
      } catch (_: Exception) {
      }
    }
  }

  private fun findPreferredHeadset(): AudioDeviceInfo? {
    val devices = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      audioManager.availableCommunicationDevices
    } else {
      audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
    }
    return devices.firstOrNull { isBluetoothHeadsetType(it.type) }
      ?: devices.firstOrNull { isWiredHeadsetType(it.type) }
  }

  private fun isBluetoothHeadsetType(type: Int): Boolean {
    if (type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) {
      return true
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
      type == AudioDeviceInfo.TYPE_BLE_HEADSET
    ) {
      return true
    }
    return false
  }

  private fun isWiredHeadsetType(type: Int): Boolean {
    return type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
      type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
      type == AudioDeviceInfo.TYPE_USB_HEADSET
  }

  private fun isHeadsetType(type: Int): Boolean {
    return isBluetoothHeadsetType(type) || isWiredHeadsetType(type)
  }

  private fun describeDevice(device: AudioDeviceInfo?): String {
    if (device == null) {
      return "speaker"
    }
    val product = device.productName?.toString()?.trim()
    return if (!product.isNullOrEmpty()) product else "headset"
  }

  /**
   * Immediately flushes playback and pauses mic on ExpoTwoWayAudioModule's AudioEngine
   * in the same millisecond as headset drop, without requiring a JS bridge round-trip.
   */
  private fun silenceTwoWayAudioEngine() {
    try {
      val cls = Class.forName("expo.modules.twowayaudio.ExpoTwoWayAudioModule")
      val companionField = cls.getDeclaredField("Companion")
      val companion = companionField.get(null) ?: return
      val getEngine = companion.javaClass.getMethod("getAudioEngine")
      val engine = getEngine.invoke(companion) ?: return
      engine.javaClass.getMethod("flushPlayback").invoke(engine)
      engine.javaClass.getMethod("toggleRecording", Boolean::class.javaPrimitiveType)
        .invoke(engine, false)
    } catch (e: Exception) {
      Log.d(TAG, "Optional native AudioEngine flush skipped: ${e.message}")
    }
  }
}
