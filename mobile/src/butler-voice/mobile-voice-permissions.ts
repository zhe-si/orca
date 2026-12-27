import * as ReactNative from 'react-native'
import type { Permission } from 'react-native'

export type AndroidVoicePermissionsResult = {
  notificationsGranted: boolean
  bluetoothConnectGranted: boolean
}

/**
 * Requests Android 12+ BLUETOOTH_CONNECT and Android 13+ POST_NOTIFICATIONS runtime permissions
 * required by VoiceCallSignalingService foreground service types and Telecom call notifications.
 */
export async function ensureAndroidVoiceCallPermissions(): Promise<AndroidVoicePermissionsResult> {
  if (ReactNative.Platform.OS !== 'android') {
    return { notificationsGranted: true, bluetoothConnectGranted: true }
  }
  const permissionsAndroid =
    'PermissionsAndroid' in ReactNative ? ReactNative.PermissionsAndroid : undefined
  if (!permissionsAndroid) {
    return { notificationsGranted: true, bluetoothConnectGranted: true }
  }
  const apiLevel =
    typeof ReactNative.Platform.Version === 'number'
      ? ReactNative.Platform.Version
      : Number(ReactNative.Platform.Version)
  const toRequest: Permission[] = []
  if (apiLevel >= 33) {
    toRequest.push(permissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)
  }
  if (apiLevel >= 31) {
    toRequest.push(permissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT)
  }
  if (toRequest.length === 0) {
    return { notificationsGranted: true, bluetoothConnectGranted: true }
  }
  try {
    const results = await permissionsAndroid.requestMultiple(toRequest)
    return {
      notificationsGranted:
        apiLevel < 33 ||
        results[permissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS] ===
          permissionsAndroid.RESULTS.GRANTED,
      bluetoothConnectGranted:
        apiLevel < 31 ||
        results[permissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT] ===
          permissionsAndroid.RESULTS.GRANTED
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
