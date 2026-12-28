package expo.modules.orcavoicecall

import android.annotation.SuppressLint
import android.app.AppOpsManager
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat

enum class OemBrandFamily {
  COLOROS,
  HARMONY_MAGIC,
  HYPEROS_MIUI,
  ORIGINOS,
  GENERIC
}

data class OemIntentSpec(
  val action: String? = null,
  val packageName: String? = null,
  val className: String? = null
)

/**
 * Verifiable background incoming-call health inspector and crash-safe OEM settings navigator
 * for ColorOS (OnePlus/OPPO/realme), HarmonyOS/MagicOS (Huawei/Honor), HyperOS/MIUI (Xiaomi/Redmi),
 * and OriginOS (vivo/iQOO).
 * Every OEM component jump is pre-verified with canLaunchSafely() and wrapped in try/catch fallback
 * so missing or permission-protected ROM activities never crash.
 */
object OemPermissionNavigator {
  private const val APP_LABEL_ZH = "栗子"
  private const val COLOROS_AUTO_START_KEYWORD = "自启动管理"
  private const val HARMONY_APP_LAUNCH_KEYWORD = "应用启动管理"
  private const val VIVO_HIGH_POWER_ACTION = "com.vivo.abe.highpower.search.powermanageractivity"
  private const val VIVO_HIGH_POWER_KEYWORD = "后台耗电管理"
  private const val VIVO_AUTO_START_KEYWORD = "自启动"
  internal const val OPSTR_USE_FULL_SCREEN_INTENT = "android:use_full_screen_intent"

  /**
   * Evaluates real lock-screen FullScreenIntent readiness on Android 14+.
   * On ColorOS 16, NotificationManager.canUseFullScreenIntent() can return true while AppOps
   * USE_FULL_SCREEN_INTENT is still MODE_DEFAULT (silently rejected by SystemUI); treat
   * MODE_DEFAULT on ColorOS as false so the checkup prompts the user to toggle it cleanly.
   */
  internal fun evaluateFullScreenIntentAllowed(
    sdkInt: Int,
    canUseFullScreenIntent: Boolean,
    appOpMode: Int?,
    brandFamily: OemBrandFamily
  ): Boolean {
    if (sdkInt < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      return true
    }
    if (!canUseFullScreenIntent) {
      return false
    }
    if (appOpMode == null) {
      return true
    }
    return when (appOpMode) {
      AppOpsManager.MODE_ALLOWED -> true
      AppOpsManager.MODE_IGNORED,
      AppOpsManager.MODE_ERRORED -> false
      AppOpsManager.MODE_DEFAULT -> brandFamily != OemBrandFamily.COLOROS
      else -> false
    }
  }

  @Suppress("DEPRECATION")
  private fun checkFullScreenIntentAppOpMode(context: Context): Int? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return null
    }
    val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager ?: return null
    return runCatching {
      appOps.unsafeCheckOpNoThrow(
        OPSTR_USE_FULL_SCREEN_INTENT,
        Process.myUid(),
        context.packageName
      )
    }.getOrNull()
  }

  fun resolveBrandFamily(manufacturer: String?, brand: String?): OemBrandFamily {
    val combined = "${manufacturer.orEmpty()} ${brand.orEmpty()}".lowercase()
    return when {
      combined.contains("oneplus") ||
        combined.contains("oppo") ||
        combined.contains("oplus") ||
        combined.contains("realme") -> OemBrandFamily.COLOROS
      combined.contains("huawei") || combined.contains("honor") -> OemBrandFamily.HARMONY_MAGIC
      combined.contains("xiaomi") ||
        combined.contains("redmi") ||
        combined.contains("poco") -> OemBrandFamily.HYPEROS_MIUI
      combined.contains("vivo") || combined.contains("iqoo") -> OemBrandFamily.ORIGINOS
      else -> OemBrandFamily.GENERIC
    }
  }

  fun primaryDirectIntentSpecs(family: OemBrandFamily): List<OemIntentSpec> = when (family) {
    OemBrandFamily.COLOROS -> listOf(
      OemIntentSpec(
        packageName = "com.oplus.battery",
        className = "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity"
      )
    )
    OemBrandFamily.HARMONY_MAGIC -> listOf(
      OemIntentSpec(
        packageName = "com.huawei.systemmanager",
        className = "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"
      ),
      OemIntentSpec(
        packageName = "com.huawei.systemmanager",
        className = "com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity"
      ),
      OemIntentSpec(
        packageName = "com.hihonor.systemmanager",
        className = "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity"
      )
    )
    OemBrandFamily.HYPEROS_MIUI -> listOf(
      OemIntentSpec(
        packageName = "com.miui.securitycenter",
        className = "com.miui.permcenter.autostart.AutoStartManagementActivity"
      )
    )
    OemBrandFamily.ORIGINOS -> listOf(
      OemIntentSpec(action = VIVO_HIGH_POWER_ACTION),
      OemIntentSpec(
        packageName = "com.vivo.abe",
        className = "com.vivo.applicationbehaviorengine.ui.ExcessivePowerManagerActivity"
      )
    )
    OemBrandFamily.GENERIC -> emptyList()
  }

  fun secondaryDirectIntentSpecs(family: OemBrandFamily): List<OemIntentSpec> = when (family) {
    OemBrandFamily.COLOROS -> listOf(
      OemIntentSpec(
        packageName = "com.coloros.safecenter",
        className = "com.coloros.safecenter.permission.startup.StartupAppListActivity"
      ),
      OemIntentSpec(
        packageName = "com.oppo.safe",
        className = "com.oppo.safe.permission.startup.StartupAppListActivity"
      ),
      OemIntentSpec(
        packageName = "com.oneplus.security",
        className = "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity"
      )
    )
    OemBrandFamily.ORIGINOS -> listOf(
      OemIntentSpec(
        packageName = "com.vivo.permissionmanager",
        className = "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"
      ),
      OemIntentSpec(
        packageName = "com.iqoo.secure",
        className = "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager"
      )
    )
    OemBrandFamily.HARMONY_MAGIC,
    OemBrandFamily.HYPEROS_MIUI,
    OemBrandFamily.GENERIC -> emptyList()
  }

  fun resolveFirstLaunchableSpec(
    specs: List<OemIntentSpec>,
    canLaunch: (OemIntentSpec) -> Boolean
  ): OemIntentSpec? = specs.firstOrNull(canLaunch)

  /**
   * Pre-verifies that an OEM intent resolves to an enabled, exported activity without a privileged
   * permission guard so third-party launches never throw SecurityException.
   */
  fun canLaunchSafely(context: Context, intent: Intent): Boolean {
    val resolved = runCatching {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.packageManager.resolveActivity(
          intent,
          PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong())
        )
      } else {
        @Suppress("DEPRECATION")
        context.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)
      }
    }.getOrNull() ?: return false
    val info = resolved.activityInfo ?: return false
    return info.enabled && info.exported && info.permission.isNullOrBlank()
  }

  fun getStatus(context: Context): Map<String, Any> {
    val appCtx = context.applicationContext
    val manufacturer = Build.MANUFACTURER ?: "unknown"
    val model = Build.MODEL ?: "unknown"
    val brand = Build.BRAND ?: ""
    val family = resolveBrandFamily(manufacturer, brand)

    val powerManager = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val ignoringBatteryOptimizations = runCatching {
      powerManager?.isIgnoringBatteryOptimizations(appCtx.packageName) == true
    }.getOrDefault(false)

    val notificationsEnabled = runCatching {
      NotificationManagerCompat.from(appCtx).areNotificationsEnabled()
    }.getOrDefault(false)

    val notificationManager =
      appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    val rawCanUseFsi = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      runCatching { notificationManager?.canUseFullScreenIntent() == true }.getOrDefault(false)
    } else {
      true
    }
    val fsiAppOpMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && rawCanUseFsi) {
      checkFullScreenIntentAppOpMode(appCtx)
    } else {
      null
    }
    val fullScreenIntentAllowed = evaluateFullScreenIntentAllowed(
      sdkInt = Build.VERSION.SDK_INT,
      canUseFullScreenIntent = rawCanUseFsi,
      appOpMode = fsiAppOpMode,
      brandFamily = family
    )

    val canDirectPrimary = resolveFirstLaunchableSpec(primaryDirectIntentSpecs(family)) { spec ->
      canLaunchSafely(appCtx, buildIntentFromSpec(appCtx, spec))
    } != null
    val canDirectSecondary = resolveFirstLaunchableSpec(secondaryDirectIntentSpecs(family)) { spec ->
      canLaunchSafely(appCtx, buildIntentFromSpec(appCtx, spec))
    } != null

    return mapOf(
      "ignoringBatteryOptimizations" to ignoringBatteryOptimizations,
      "notificationsEnabled" to notificationsEnabled,
      "fullScreenIntentAllowed" to fullScreenIntentAllowed,
      "oemBrandFamily" to family.name,
      "manufacturer" to manufacturer,
      "model" to model,
      "sdkInt" to Build.VERSION.SDK_INT,
      "canLaunchDirectOemPrimary" to canDirectPrimary,
      "canLaunchDirectOemSecondary" to canDirectSecondary,
      // Legacy aliases kept for backwards compatibility.
      "apiLevel" to Build.VERSION.SDK_INT,
      "batteryUnrestricted" to ignoringBatteryOptimizations,
      "fullScreenIntentGranted" to fullScreenIntentAllowed,
      "isHuawei" to (family == OemBrandFamily.HARMONY_MAGIC),
      "isOnePlus" to (family == OemBrandFamily.COLOROS)
    )
  }

  @SuppressLint("BatteryLife")
  fun requestIgnoreBatteryOptimizations(context: Context): Boolean {
    val appCtx = context.applicationContext
    val pm = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val alreadyIgnoring = runCatching {
      pm?.isIgnoringBatteryOptimizations(appCtx.packageName) == true
    }.getOrDefault(false)

    if (!alreadyIgnoring) {
      val directReq = Intent(
        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
        Uri.parse("package:${appCtx.packageName}")
      )
      if (tryStartActivity(appCtx, directReq)) {
        return true
      }
    }
    val listIntent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
    if (tryStartActivity(appCtx, listIntent)) {
      return true
    }
    return openAppDetailsSettings(appCtx)
  }

  fun openNotificationSettings(context: Context): Boolean {
    val appCtx = context.applicationContext
    val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
      putExtra(Settings.EXTRA_APP_PACKAGE, appCtx.packageName)
    }
    if (tryStartActivity(appCtx, intent)) {
      return true
    }
    return openAppDetailsSettings(appCtx)
  }

  fun openFullScreenIntentSettings(context: Context): Boolean {
    val appCtx = context.applicationContext
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      val intent = Intent(
        Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
        Uri.parse("package:${appCtx.packageName}")
      )
      if (tryStartActivity(appCtx, intent)) {
        return true
      }
    }
    return openNotificationSettings(appCtx)
  }

  fun openOemBackgroundSettings(context: Context, step: String = "primary"): Map<String, Any> {
    val appCtx = context.applicationContext
    val family = resolveBrandFamily(Build.MANUFACTURER, Build.BRAND)
    val isSecondary = step.equals("secondary", ignoreCase = true)

    if (isSecondary) {
      if (tryLaunchFirstSafeSpec(appCtx, secondaryDirectIntentSpecs(family))) {
        return mapOf("launched" to true, "direct" to true, "copiedKeyword" to "")
      }
      return when (family) {
        OemBrandFamily.COLOROS -> {
          copyText(appCtx, COLOROS_AUTO_START_KEYWORD)
          val launched = openSystemSettingsOrAppDetails(appCtx)
          mapOf("launched" to launched, "direct" to false, "copiedKeyword" to COLOROS_AUTO_START_KEYWORD)
        }
        OemBrandFamily.ORIGINOS -> {
          copyText(appCtx, VIVO_AUTO_START_KEYWORD)
          val launched = openAppDetailsSettings(appCtx) || openSystemSettingsOrAppDetails(appCtx)
          mapOf("launched" to launched, "direct" to false, "copiedKeyword" to VIVO_AUTO_START_KEYWORD)
        }
        else -> {
          val launched = openAppDetailsSettings(appCtx)
          mapOf("launched" to launched, "direct" to false, "copiedKeyword" to "")
        }
      }
    }

    if (tryLaunchFirstSafeSpec(appCtx, primaryDirectIntentSpecs(family))) {
      return mapOf("launched" to true, "direct" to true, "copiedKeyword" to "")
    }
    return when (family) {
      OemBrandFamily.COLOROS -> {
        val launched = openAppDetailsSettings(appCtx)
        mapOf("launched" to launched, "direct" to false, "copiedKeyword" to "")
      }
      OemBrandFamily.HARMONY_MAGIC -> {
        copyText(appCtx, HARMONY_APP_LAUNCH_KEYWORD)
        val launched = openSystemSettingsOrAppDetails(appCtx)
        mapOf("launched" to launched, "direct" to false, "copiedKeyword" to HARMONY_APP_LAUNCH_KEYWORD)
      }
      OemBrandFamily.ORIGINOS -> {
        copyText(appCtx, VIVO_HIGH_POWER_KEYWORD)
        val batteryIntent = Intent(Intent.ACTION_POWER_USAGE_SUMMARY)
        val launched = tryStartActivity(appCtx, batteryIntent) || openSystemSettingsOrAppDetails(appCtx)
        mapOf("launched" to launched, "direct" to false, "copiedKeyword" to VIVO_HIGH_POWER_KEYWORD)
      }
      OemBrandFamily.HYPEROS_MIUI,
      OemBrandFamily.GENERIC -> {
        val launched = openAppDetailsSettings(appCtx)
        mapOf("launched" to launched, "direct" to false, "copiedKeyword" to "")
      }
    }
  }

  fun openSetting(context: Context, key: String): Boolean {
    return when (key) {
      "battery_unrestricted" -> requestIgnoreBatteryOptimizations(context)
      "notifications" -> openNotificationSettings(context)
      "full_screen_intent" -> openFullScreenIntentSettings(context)
      "autostart_background" -> openOemBackgroundSettings(context, "primary")["launched"] == true
      "autostart_secondary" -> openOemBackgroundSettings(context, "secondary")["launched"] == true
      "huawei_background_popup" -> {
        val appCtx = context.applicationContext
        val popupSpecs = listOf(
          OemIntentSpec(
            packageName = "com.huawei.systemmanager",
            className = "com.huawei.systemmanager.addviewmonitor.AddViewMonitorActivity"
          ),
          OemIntentSpec(
            packageName = "com.hihonor.systemmanager",
            className = "com.hihonor.systemmanager.addviewmonitor.AddViewMonitorActivity"
          )
        )
        tryLaunchFirstSafeSpec(appCtx, popupSpecs) || openNotificationSettings(appCtx)
      }
      else -> openAppDetailsSettings(context.applicationContext)
    }
  }

  private fun buildIntentFromSpec(context: Context, spec: OemIntentSpec): Intent =
    Intent().apply {
      if (!spec.action.isNullOrBlank()) {
        action = spec.action
      }
      if (!spec.packageName.isNullOrBlank() && !spec.className.isNullOrBlank()) {
        component = ComponentName(spec.packageName, spec.className)
      }
      putExtra("package_name", context.packageName)
      putExtra("package_label", APP_LABEL_ZH)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }

  private fun tryLaunchFirstSafeSpec(context: Context, specs: List<OemIntentSpec>): Boolean {
    for (spec in specs) {
      val intent = buildIntentFromSpec(context, spec)
      if (canLaunchSafely(context, intent) && tryStartActivity(context, intent)) {
        return true
      }
    }
    return false
  }

  private fun copyText(context: Context, text: String) {
    runCatching {
      val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      cm?.setPrimaryClip(ClipData.newPlainText("lizi_setting_keyword", text))
    }
  }

  private fun openSystemSettingsOrAppDetails(context: Context): Boolean {
    val settingsIntent = Intent(Settings.ACTION_SETTINGS)
    return tryStartActivity(context, settingsIntent) || openAppDetailsSettings(context)
  }

  private fun openAppDetailsSettings(context: Context): Boolean {
    val appDetails = Intent(
      Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
      Uri.fromParts("package", context.packageName, null)
    )
    return tryStartActivity(context, appDetails)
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
