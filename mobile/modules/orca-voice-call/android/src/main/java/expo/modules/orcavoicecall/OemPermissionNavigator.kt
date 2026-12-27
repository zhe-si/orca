package expo.modules.orcavoicecall

import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings

/**
 * Safe one-tap OEM permission navigator for OnePlus (Android 16 / ColorOS / OxygenOS)
 * and Huawei (HarmonyOS 4 / EMUI / Android 10). Every OEM deep-link falls back cleanly
 * to standard Android App Info so ActivityNotFoundException / SecurityException can never crash.
 */
object OemPermissionNavigator {
  fun getStatus(context: Context): Map<String, Any> {
    val manufacturer = (Build.MANUFACTURER ?: "").lowercase()
    val brand = (Build.BRAND ?: "").lowercase()
    val isHuawei = manufacturer.contains("huawei") || manufacturer.contains("honor") ||
      brand.contains("huawei") || brand.contains("honor")
    val isOnePlus = manufacturer.contains("oneplus") || manufacturer.contains("oppo") ||
      manufacturer.contains("oplus") || brand.contains("oneplus")

    val powerManager = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val batteryUnrestricted = powerManager?.isIgnoringBatteryOptimizations(context.packageName) ?: false

    val notificationManager =
      context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    val notificationsEnabled = notificationManager?.areNotificationsEnabled() ?: false
    val fullScreenIntentGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      notificationManager?.canUseFullScreenIntent() ?: false
    } else {
      true
    }

    return mapOf(
      "manufacturer" to (Build.MANUFACTURER ?: "unknown"),
      "apiLevel" to Build.VERSION.SDK_INT,
      "batteryUnrestricted" to batteryUnrestricted,
      "fullScreenIntentGranted" to fullScreenIntentGranted,
      "notificationsEnabled" to notificationsEnabled,
      "isHuawei" to isHuawei,
      "isOnePlus" to isOnePlus
    )
  }

  fun openSetting(context: Context, key: String): Boolean {
    val candidates = when (key) {
      "battery_unrestricted" -> listOf(
        Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
          data = Uri.parse("package:${context.packageName}")
        },
        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
      )
      "autostart_background" -> listOf(
        // OnePlus / ColorOS / OxygenOS
        componentIntent("com.oplus.battery", "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity"),
        componentIntent("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
        componentIntent("com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity"),
        // Huawei HarmonyOS / EMUI
        componentIntent("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
        componentIntent("com.huawei.systemmanager", "com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity"),
        componentIntent("com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity")
      )
      "full_screen_intent" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        listOf(
          Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT).apply {
            data = Uri.parse("package:${context.packageName}")
          }
        )
      } else {
        listOf(appNotificationSettingsIntent(context))
      }
      "huawei_background_popup" -> listOf(
        componentIntent("com.huawei.systemmanager", "com.huawei.systemmanager.addviewmonitor.AddViewMonitorActivity"),
        componentIntent("com.huawei.systemmanager", "com.huawei.notificationmanager.ui.NotificationManagmentActivity"),
        componentIntent("com.hihonor.systemmanager", "com.hihonor.systemmanager.addviewmonitor.AddViewMonitorActivity"),
        appNotificationSettingsIntent(context)
      )
      else -> emptyList()
    }

    for (intent in candidates) {
      if (tryStartActivity(context, intent)) {
        return true
      }
    }
    return tryStartActivity(context, appDetailsIntent(context))
  }

  private fun componentIntent(pkg: String, cls: String): Intent {
    return Intent().setComponent(ComponentName(pkg, cls))
  }

  private fun appNotificationSettingsIntent(context: Context): Intent {
    return Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
      putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
    }
  }

  private fun appDetailsIntent(context: Context): Intent {
    return Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
      data = Uri.parse("package:${context.packageName}")
    }
  }

  private fun tryStartActivity(context: Context, intent: Intent): Boolean {
    return try {
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
      true
    } catch (_: ActivityNotFoundException) {
      false
    } catch (_: SecurityException) {
      false
    } catch (_: Exception) {
      false
    }
  }
}
