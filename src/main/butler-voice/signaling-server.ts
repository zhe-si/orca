import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { networkInterfaces } from 'node:os'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  isPrivateOrLoopbackHost,
  type ButlerVoiceRuntimeEvent,
  type ButlerVoiceSignalingCredentials
} from '../../packages/butler-voice/src'

const MAX_SIGNALING_CLIENTS = 8
const HEARTBEAT_MS = 45_000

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

function discoverPrivateIpv4(): string {
  const ifaces = networkInterfaces()
  let lanFallback: string | null = null
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4') {
        continue
      }
      // Prefer WireGuard / Tailscale CGNAT (100.64/10) or wg* interface first.
      const isWgName = /wg|wireguard|tailscale/i.test(name)
      const isWireGuardSubnet =
        entry.address.startsWith('10.10.') || entry.address.startsWith('100.') || isWgName
      if (isWireGuardSubnet) {
        return entry.address
      }
      if (!lanFallback && isPrivateOrLoopbackHost(entry.address)) {
        lanFallback = entry.address
      }
    }
  }
  return lanFallback ?? '127.0.0.1'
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

/**
 * Authenticated, ultra-lightweight WebSocket signaling endpoint for Android keep-alive
 * `VoiceCallSignalingService`. Rejects any unauthenticated upgrade with HTTP 401 and
 * pushes Switchboard `incoming-call` / `incoming-call-canceled` frames in real time.
 */
export class ButlerVoiceSignalingServer {
  private readonly token = randomBytes(32).toString('base64url')
  private readonly clients = new Set<WebSocket>()
  private httpServer: Server | null = null
  private wsServer: WebSocketServer | null = null
  private boundPort = 0
  private startPromise: Promise<number> | null = null
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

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
    const preferredPort = Number.isInteger(envPort) && envPort > 0 && envPort < 65535 ? envPort : 0
    const port = await this.ensureStarted(preferredPort)
    const host = discoverPrivateIpv4()
    const primaryUrl = validateSignalingUrl(`ws://${host}:${port}/v1/butler-voice/signaling`)
    const fallbackUrl = fallbackPublicWssUrl
      ? validateSignalingUrl(fallbackPublicWssUrl)
      : undefined
    return {
      primaryUrl,
      ...(fallbackUrl ? { fallbackUrl } : {}),
      authHeader: `Bearer ${this.token}`,
      port
    }
  }

  broadcast(event: ButlerVoiceRuntimeEvent): void {
    if (
      this.disposed ||
      (event.type !== 'incoming-call' && event.type !== 'incoming-call-canceled')
    ) {
      return
    }
    const payload = JSON.stringify(event)
    for (const client of this.clients) {
      if (client.readyState === 1) {
        try {
          client.send(payload)
        } catch {
          // ignore dropped socket
        }
      }
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    for (const client of this.clients) {
      try {
        client.close(1001, 'server_shutdown')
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

  private listen(preferredPort: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const httpServer = createServer((_req, res) => {
        res.statusCode = 404
        res.end('Not found')
      })
      const wsServer = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 })

      httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const pathname = (req.url ?? '').split('?')[0]
        if (pathname !== '/v1/butler-voice/signaling') {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        if (!safeBearerMatch(this.token, req.headers.authorization)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        if (this.clients.size >= MAX_SIGNALING_CLIENTS) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        wsServer.handleUpgrade(req, socket, head, (ws) => {
          this.clients.add(ws)
          ws.on('close', () => {
            this.clients.delete(ws)
          })
          ws.on('error', () => {
            this.clients.delete(ws)
          })
          ws.send(JSON.stringify({ type: 'signaling.ready', connectedAt: Date.now() }))
        })
      })

      httpServer.once('error', (err) => {
        reject(err)
      })
      httpServer.listen(preferredPort, '0.0.0.0', () => {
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
      for (const client of this.clients) {
        if (client.readyState === 1) {
          try {
            client.ping()
          } catch {
            // ignore
          }
        }
      }
      this.scheduleHeartbeat()
    }, HEARTBEAT_MS)
  }
}
