import { PermissionsAndroid, Platform, type Permission } from 'react-native'

export type AndroidVoicePermissionsResult = {
  notificationsGranted: boolean
  bluetoothConnectGranted: boolean
}

/**
 * Requests Android 12+ BLUETOOTH_CONNECT and Android 13+ POST_NOTIFICATIONS runtime permissions
 * required by VoiceCallSignalingService foreground service types and Telecom call notifications.
 */
export async function ensureAndroidVoiceCallPermissions(): Promise<AndroidVoicePermissionsResult> {
  if (Platform.OS !== 'android') {
    return { notificationsGranted: true, bluetoothConnectGranted: true }
  }
  const apiLevel =
    typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version)
  const toRequest: Permission[] = []
  if (apiLevel >= 33) {
    toRequest.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)
  }
  if (apiLevel >= 31) {
    toRequest.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT)
  }
  if (toRequest.length === 0) {
    return { notificationsGranted: true, bluetoothConnectGranted: true }
  }
  try {
    const results = await PermissionsAndroid.requestMultiple(toRequest)
    return {
      notificationsGranted:
        apiLevel < 33 ||
        results[PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS] ===
          PermissionsAndroid.RESULTS.GRANTED,
      bluetoothConnectGranted:
        apiLevel < 31 ||
        results[PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT] ===
          PermissionsAndroid.RESULTS.GRANTED
    }
  } catch {
    return { notificationsGranted: false, bluetoothConnectGranted: false }
  }
}

export function isVoiceSecretaryCallDeepLink(url: string): boolean {
  const clean = url.trim().toLowerCase()
  return (
    clean.startsWith('orca://voice-secretary/call') ||
    clean === '/voice-secretary/call' ||
    clean.startsWith('/voice-secretary/call?')
  )
}
