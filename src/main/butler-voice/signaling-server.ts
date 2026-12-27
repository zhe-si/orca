import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { errorMessage } from '#shared/errors/error-message'
import {
  isPrivateOrLoopbackHost,
  type ButlerVoiceConnectedDevice,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceSignalingCredentials
} from '../../packages/butler-voice/src'

const MAX_SIGNALING_CLIENTS = 8
const HEARTBEAT_MS = 20_000
const SIGNALING_PATH = '/v1/butler-voice/signaling'

type SignalingClientRecord = {
  id: string
  ws: WebSocket
  remoteAddress: string
  connectedAt: number
  deviceName?: string
  isAlive: boolean
}

type CandidateHost = {
  host: string
  priority: number
}

function safeBearerMatch(expectedToken: string, headerValue: string | undefined): boolean {
  if (!headerValue) {
    return false
  }
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim())
  if (!match) {
    return false
  }
  const provided = Buffer.from(match[1].trim(), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (provided.length !== expected.length) {
    return false
  }
  return timingSafeEqual(provided, expected)
}

function isRfc6598Cgnat(address: string): boolean {
  const match = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(address)
  if (!match) {
    return false
  }
  const second = Number(match[1])
  return second >= 64 && second <= 127
}

function isVirtualBridgeInterface(name: string, address: string): boolean {
  if (
    /^(bridge|docker|veth|vmnet|vboxnet|br-|virbr|podman|anpi|awdl|llw|lo|vEthernet)/i.test(name)
  ) {
    return true
  }
  // Apple Virtualization / OrbStack / Colima default host bridge subnet on macOS.
  if (address.startsWith('192.168.64.')) {
    return true
  }
  return false
}

function isPrimaryLanInterface(name: string): boolean {
  return /^(en\d+|eth\d+|wlan\d+|wi-fi|wifi|ethernet)/i.test(name)
}

function scoreInterfaceCandidate(name: string, address: string): number {
  // Priority 1: Boss WireGuard subnet (10.66.x.x, works on macOS utun*, Linux wg*, Windows).
  if (address.startsWith('10.66.')) {
    return 10
  }
  // Priority 2: Other WireGuard / Tailscale tunnels.
  if (/^(wg|wireguard|tailscale|ts)/i.test(name) || address.startsWith('10.10.')) {
    return 20
  }
  if (isRfc6598Cgnat(address)) {
    return 25
  }
  // Priority 3: Real LAN NICs (Wi-Fi / Ethernet), excluding virtual host bridges.
  if (isPrimaryLanInterface(name) && !isVirtualBridgeInterface(name, address)) {
    return address.startsWith('192.168.') ? 30 : 35
  }
  // Priority 4: Other non-bridge utun / private interfaces.
  if (!isVirtualBridgeInterface(name, address)) {
    return 40
  }
  // Priority 5: Virtual bridges only as last-resort fallback.
  return 60
}

/**
 * Discovers ordered candidate host addresses for mobile signaling:
 * 1) `ORCA_VOICE_SIGNALING_HOST` env override (if set)
 * 2) WireGuard `10.66.*` (including macOS `utun*`)
 * 3) Other WireGuard / Tailscale subnets
 * 4) Real LAN private IPv4s (Wi-Fi / Ethernet)
 * 5) Remaining private IPv4s as fallback candidates.
 */
export function discoverSignalingHosts(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
  envHost: string | undefined = process.env.ORCA_VOICE_SIGNALING_HOST
): string[] {
  const scored: CandidateHost[] = []
  const explicit = envHost?.trim()
  if (explicit) {
    scored.push({ host: explicit, priority: 0 })
  }
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4') {
        continue
      }
      const address = entry.address.trim()
      if (!address || address.startsWith('169.254.') || !isPrivateOrLoopbackHost(address)) {
        continue
      }
      scored.push({ host: address, priority: scoreInterfaceCandidate(name, address) })
    }
  }
  scored.sort((a, b) => a.priority - b.priority || a.host.localeCompare(b.host))
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const item of scored) {
    if (!seen.has(item.host)) {
      seen.add(item.host)
      ordered.push(item.host)
    }
  }
  return ordered.length > 0 ? ordered : ['127.0.0.1']
}

function buildCandidateSignalingUrl(hostOrUrl: string, port: number): string {
  const trimmed = hostOrUrl.trim()
  if (/^wss?:\/\//i.test(trimmed)) {
    return validateSignalingUrl(trimmed)
  }
  return validateSignalingUrl(`ws://${trimmed}:${port}${SIGNALING_PATH}`)
}

export function validateSignalingUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim())
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error('Signaling URL must use wss:// or ws://')
  }
  if (parsed.protocol === 'ws:' && !isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(
      'Public signaling URL must use wss:// (ws:// is allowed only on loopback or WireGuard/LAN)'
    )
  }
  return parsed.toString()
}

function normalizeRemoteAddress(raw: string | undefined): string {
  if (!raw) {
    return 'unknown'
  }
  return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw
}

function readDeviceNameHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers['x-orca-device-name']
  const value = Array.isArray(raw) ? raw[0] : raw
  const clean = value?.trim()
  return clean ? clean.slice(0, 80) : undefined
}

export type ButlerVoiceSignalingServerOptions = {
  onClientsChanged?: () => void
  getNetworkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>
  getEnvHost?: () => string | undefined
}

/**
 * Authenticated, ultra-lightweight WebSocket signaling endpoint for Android keep-alive
 * `VoiceCallSignalingService`. Rejects unauthenticated upgrades with HTTP 401, maintains
 * 20s ping/pong liveness with dead-peer eviction, and broadcasts Switchboard call frames.
 */
export class ButlerVoiceSignalingServer {
  private readonly token = randomBytes(32).toString('base64url')
  private readonly clients = new Map<WebSocket, SignalingClientRecord>()
  private readonly onClientsChanged?: () => void
  private readonly getNetworkInterfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>
  private readonly getEnvHost: () => string | undefined
  private httpServer: Server | null = null
  private wsServer: WebSocketServer | null = null
  private boundPort = 0
  private startPromise: Promise<number> | null = null
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: ButlerVoiceSignalingServerOptions = {}) {
    this.onClientsChanged = options.onClientsChanged
    this.getNetworkInterfaces = options.getNetworkInterfaces ?? (() => networkInterfaces())
    this.getEnvHost = options.getEnvHost ?? (() => process.env.ORCA_VOICE_SIGNALING_HOST)
  }

  async ensureStarted(preferredPort = 0): Promise<number> {
    if (this.disposed) {
      throw new Error('Signaling server has been disposed')
    }
    if (this.boundPort > 0) {
      return this.boundPort
    }
    if (this.startPromise) {
      return this.startPromise
    }
    this.startPromise = this.listen(preferredPort)
    try {
      return await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  async getCredentials(fallbackPublicWssUrl?: string): Promise<ButlerVoiceSignalingCredentials> {
    const envPort = Number(process.env.ORCA_VOICE_SIGNALING_PORT)
    const preferredPort = Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 0
    const port = await this.ensureStarted(preferredPort)
    const urls = this.buildCandidateUrls(port, fallbackPublicWssUrl)
    const [primaryUrl, ...fallbackUrls] = urls
    return {
      primaryUrl,
      ...(fallbackUrls[0] ? { fallbackUrl: fallbackUrls[0] } : {}),
      fallbackUrls,
      authHeader: `Bearer ${this.token}`,
      port
    }
  }

  getConnectedClientCount(): number {
    let active = 0
    for (const record of this.clients.values()) {
      if (record.ws.readyState === 1) {
        active += 1
      }
    }
    return active
  }

  getConnectedDevices(): ButlerVoiceConnectedDevice[] {
    const devices: ButlerVoiceConnectedDevice[] = []
    for (const record of this.clients.values()) {
      if (record.ws.readyState !== 1) {
        continue
      }
      devices.push({
        id: record.id,
        remoteAddress: record.remoteAddress,
        connectedAt: record.connectedAt,
        ...(record.deviceName ? { deviceName: record.deviceName } : {})
      })
    }
    return devices
  }

  getEndpointPreview(): { primaryUrl?: string; fallbackUrls: string[]; port: number } {
    if (this.boundPort <= 0) {
      return { fallbackUrls: [], port: 0 }
    }
    const [primaryUrl, ...fallbackUrls] = this.buildCandidateUrls(this.boundPort)
    return { primaryUrl, fallbackUrls, port: this.boundPort }
  }

  broadcast(event: ButlerVoiceRuntimeEvent): number {
    if (
      this.disposed ||
      (event.type !== 'incoming-call' && event.type !== 'incoming-call-canceled')
    ) {
      return 0
    }
    const payload = JSON.stringify(event)
    let sent = 0
    for (const record of this.clients.values()) {
      if (record.ws.readyState === 1) {
        try {
          record.ws.send(payload)
          sent += 1
        } catch {
          // ignore dropped socket; close/heartbeat cleans up
        }
      }
    }
    return sent
  }

  dispose(): void {
    this.disposed = true
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    for (const record of this.clients.values()) {
      try {
        record.ws.close(1001, 'server_shutdown')
      } catch {
        // ignore
      }
    }
    this.clients.clear()
    try {
      this.wsServer?.close()
    } catch {
      // ignore
    }
    try {
      this.httpServer?.close()
    } catch {
      // ignore
    }
    this.wsServer = null
    this.httpServer = null
    this.boundPort = 0
  }

  private buildCandidateUrls(port: number, fallbackPublicWssUrl?: string): string[] {
    const envHost = this.getEnvHost()?.trim()
    const hosts = discoverSignalingHosts(this.getNetworkInterfaces(), envHost)
    const seen = new Set<string>()
    const urls: string[] = []
    for (const host of hosts) {
      try {
        const url = buildCandidateSignalingUrl(host, port)
        if (!seen.has(url)) {
          seen.add(url)
          urls.push(url)
        }
      } catch (error) {
        if (envHost && host === envHost) {
          console.warn(
            `[butler-voice] Ignoring invalid ORCA_VOICE_SIGNALING_HOST "${envHost}": ${errorMessage(error)}`
          )
        }
      }
    }
    if (fallbackPublicWssUrl) {
      const publicUrl = validateSignalingUrl(fallbackPublicWssUrl)
      if (!seen.has(publicUrl)) {
        seen.add(publicUrl)
        urls.push(publicUrl)
      }
    }
    if (urls.length === 0) {
      urls.push(validateSignalingUrl(`ws://127.0.0.1:${port}${SIGNALING_PATH}`))
    }
    return urls
  }

  private removeClient(ws: WebSocket): void {
    if (this.clients.delete(ws)) {
      this.notifyClientsChanged()
    }
  }

  private notifyClientsChanged(): void {
    if (this.disposed) {
      return
    }
    try {
      this.onClientsChanged?.()
    } catch {
      // Isolate listener errors.
    }
  }

  private evictStaleDuplicateClient(deviceName: string | undefined, remoteAddress: string): void {
    const matchKey = deviceName ? `name:${deviceName}` : `addr:${remoteAddress}`
    let oldest: SignalingClientRecord | null = null
    for (const record of this.clients.values()) {
      const recordKey = record.deviceName
        ? `name:${record.deviceName}`
        : `addr:${record.remoteAddress}`
      if (recordKey !== matchKey) {
        continue
      }
      if (!oldest || record.connectedAt < oldest.connectedAt) {
        oldest = record
      }
    }
    if (oldest) {
      this.clients.delete(oldest.ws)
      try {
        oldest.ws.close(1000, 'replaced_by_reconnect')
      } catch {
        // ignore
      }
    }
  }

  private listen(preferredPort: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const httpServer = createServer((_req, res) => {
        res.statusCode = 404
        res.end('Not found')
      })
      const wsServer = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 })
      let settled = false

      wsServer.on('error', (err) => {
        console.warn(`[butler-voice] Signaling WebSocketServer error: ${err.message}`)
      })

      httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const pathname = (req.url ?? '').split('?')[0]
        if (pathname !== SIGNALING_PATH) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        if (!safeBearerMatch(this.token, req.headers.authorization)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        const remoteAddress = normalizeRemoteAddress(req.socket.remoteAddress)
        const deviceName = readDeviceNameHeader(req)
        if (this.clients.size >= MAX_SIGNALING_CLIENTS) {
          this.evictStaleDuplicateClient(deviceName, remoteAddress)
        }
        if (this.clients.size >= MAX_SIGNALING_CLIENTS) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        wsServer.handleUpgrade(req, socket, head, (ws) => {
          const record: SignalingClientRecord = {
            id: `sig_${randomUUID().slice(0, 8)}`,
            ws,
            remoteAddress,
            connectedAt: Date.now(),
            deviceName,
            isAlive: true
          }
          this.clients.set(ws, record)
          ws.on('pong', () => {
            record.isAlive = true
          })
          ws.on('message', (data) => {
            record.isAlive = true
            try {
              const parsed: unknown = JSON.parse(String(data))
              if (
                typeof parsed === 'object' &&
                parsed !== null &&
                'type' in parsed &&
                parsed.type === 'ping'
              ) {
                ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }))
              }
            } catch {
              // Ignore malformed keep-alive payload.
            }
          })
          ws.on('close', () => {
            this.removeClient(ws)
          })
          ws.on('error', () => {
            this.removeClient(ws)
          })
          try {
            ws.send(
              JSON.stringify({
                type: 'signaling.ready',
                clientId: record.id,
                connectedAt: record.connectedAt
              })
            )
          } catch {
            this.removeClient(ws)
            return
          }
          this.notifyClientsChanged()
        })
      })

      httpServer.on('error', (err) => {
        if (!settled) {
          settled = true
          reject(err)
          return
        }
        console.warn(`[butler-voice] Signaling HTTP server error: ${err.message}`)
      })
      httpServer.listen(preferredPort, '0.0.0.0', () => {
        settled = true
        const addr = httpServer.address()
        const port = typeof addr === 'object' && addr ? addr.port : preferredPort
        this.httpServer = httpServer
        this.wsServer = wsServer
        this.boundPort = port
        this.scheduleHeartbeat()
        resolve(port)
      })
    })
  }

  private scheduleHeartbeat(): void {
    if (this.disposed) {
      return
    }
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null
      if (this.disposed) {
        return
      }
      for (const record of Array.from(this.clients.values())) {
        if (record.ws.readyState !== 1) {
          this.removeClient(record.ws)
          continue
        }
        if (!record.isAlive) {
          this.removeClient(record.ws)
          try {
            record.ws.terminate()
          } catch {
            // ignore
          }
          continue
        }
        record.isAlive = false
        try {
          record.ws.ping()
        } catch {
          this.removeClient(record.ws)
        }
      }
      this.scheduleHeartbeat()
    }, HEARTBEAT_MS)
  }
}
