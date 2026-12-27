import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'

type ConnectedDevice = {
  id: string
  remoteAddress: string
  connectedAt: number
  deviceName?: string
}

type PlaceCallResult = {
  ok: boolean
  status: 'ringing' | 'scheduled' | 'injected' | 'no_device' | 'suppressed'
  callId: string
  callbackId?: string
  scheduledForMs?: number
  signalingClientCount: number
  rpcSubscriberCount: number
  connectedDevices: ConnectedDevice[]
  warning?: string
  error?: string
}

type SignalingStatusResult = {
  signalingClientCount: number
  rpcSubscriberCount: number
  connectedDevices: ConnectedDevice[]
  primaryUrl?: string
  fallbackUrls: string[]
  port: number
}

function readOptionalValueFlag(
  flags: Map<string, string | boolean>,
  name: string
): string | undefined {
  if (!flags.has(name)) {
    return undefined
  }
  const value = flags.get(name)
  if (typeof value !== 'string' || !value.trim()) {
    throw new RuntimeClientError('invalid_argument', `Flag --${name} requires a non-empty value.`)
  }
  return value.trim()
}

function readDelaySeconds(flags: Map<string, string | boolean>): number | undefined {
  const raw = readOptionalValueFlag(flags, 'delay-sec')
  if (raw === undefined) {
    return undefined
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new RuntimeClientError(
      'invalid_argument',
      `--delay-sec must be a non-negative number (received "${raw}").`
    )
  }
  return Math.round(parsed)
}

function formatDeviceList(devices: readonly ConnectedDevice[]): string {
  if (devices.length === 0) {
    return 'none'
  }
  return devices
    .map((device) =>
      device.deviceName ? `${device.deviceName} (${device.remoteAddress})` : device.remoteAddress
    )
    .join(', ')
}

function formatPlaceCallReceipt(result: PlaceCallResult): string {
  const lines: string[] = []
  if (result.status === 'scheduled') {
    const when = result.scheduledForMs
      ? new Date(result.scheduledForMs).toLocaleString()
      : 'unknown time'
    lines.push(`Scheduled callback (${result.callbackId ?? result.callId}) for ${when}.`)
  } else if (result.status === 'ringing') {
    lines.push(`Outbound call ringing (${result.callId}).`)
  } else if (result.status === 'injected') {
    lines.push(`Active voice call detected; injected update into call ${result.callId}.`)
  } else {
    lines.push(`Outbound call failed (${result.status}): ${result.error ?? 'delivery failed'}`)
  }
  lines.push(
    `Delivery channels: signaling=${result.signalingClientCount}, rpc=${result.rpcSubscriberCount}, devices=${formatDeviceList(result.connectedDevices)}`
  )
  if (result.warning) {
    lines.push(`Warning: ${result.warning}`)
  }
  return lines.join('\n')
}

function formatSignalingStatus(status: SignalingStatusResult): string {
  const lines = [
    `Keep-alive signaling phones: ${status.signalingClientCount} (foreground RPC subscribers: ${status.rpcSubscriberCount})`,
    `Connected devices: ${formatDeviceList(status.connectedDevices)}`
  ]
  if (status.primaryUrl) {
    lines.push(`Primary signaling URL: ${status.primaryUrl}`)
  }
  if (status.fallbackUrls.length > 0) {
    lines.push(`Fallback signaling URLs: ${status.fallbackUrls.join(', ')}`)
  }
  return lines.join('\n')
}

export const VOICE_HANDLERS: Record<string, CommandHandler> = {
  'voice call': async ({ flags, client, json }) => {
    const title = readOptionalValueFlag(flags, 'title')
    if (!title) {
      throw new RuntimeClientError('invalid_argument', 'Missing required flag: --title <title>')
    }
    const reason = readOptionalValueFlag(flags, 'message') ?? ''
    const greeting = readOptionalValueFlag(flags, 'greeting')
    const delaySeconds = readDelaySeconds(flags)
    const sessionId = readOptionalValueFlag(flags, 'session')
    const worktreeId = readOptionalValueFlag(flags, 'worktree')

    const response = await client.call<PlaceCallResult>('butlerVoice.placeCall', {
      title,
      reason,
      ...(greeting ? { greeting } : {}),
      ...(delaySeconds !== undefined ? { delaySeconds } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(worktreeId ? { worktreeId } : {})
    })
    printResult(response, json, formatPlaceCallReceipt)
    if (!response.result.ok) {
      process.exitCode = 1
    }
  },
  'voice status': async ({ client, json }) => {
    const response = await client.call<SignalingStatusResult>('butlerVoice.getSignalingStatus')
    printResult(response, json, formatSignalingStatus)
  }
}
