import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HandlerContext } from '../dispatch/dispatch'
import { VOICE_HANDLERS } from './voice'

afterEach(() => {
  process.exitCode = undefined
  vi.restoreAllMocks()
})

describe('orca voice CLI handlers', () => {
  it('forwards voice call flags to butlerVoice.placeCall and exits non-zero when no device is connected', async () => {
    const calls: { method: string; params: unknown }[] = []
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const mockClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
        calls.push({ method, params })
        return {
          ok: true as const,
          result: {
            ok: false,
            status: 'no_device',
            callId: '',
            signalingClientCount: 0,
            rpcSubscriberCount: 0,
            connectedDevices: [],
            error: '当前无已连接手机'
          }
        }
      })
    }

    const ctx: HandlerContext = {
      flags: new Map<string, string | boolean>([
        ['title', '发布确认'],
        ['message', '请确认是否推生产'],
        ['delay-sec', '0'],
        ['session', 'sess_42']
      ]),
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow test stub providing only client.call.
      client: mockClient as unknown as HandlerContext['client'],
      cwd: process.cwd(),
      json: true
    }

    await VOICE_HANDLERS['voice call'](ctx)
    expect(calls).toEqual([
      {
        method: 'butlerVoice.placeCall',
        params: {
          title: '发布确认',
          reason: '请确认是否推生产',
          delaySeconds: 0,
          sessionId: 'sess_42'
        }
      }
    ])
    expect(process.exitCode).toBe(1)
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"status": "no_device"'))
  })

  it('prints clean receipt and keeps exit code 0 when scheduled or ringing succeeds', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const mockClient = {
      call: vi.fn(async () => ({
        ok: true as const,
        result: {
          ok: true,
          status: 'scheduled',
          callId: 'cb_1',
          callbackId: 'cb_1',
          scheduledForMs: 1_735_344_060_000,
          signalingClientCount: 1,
          rpcSubscriberCount: 0,
          connectedDevices: [
            {
              id: 'sig_1',
              remoteAddress: '10.66.66.4',
              connectedAt: 1_735_344_000_000,
              deviceName: 'OnePlus PJZ110'
            }
          ]
        }
      }))
    }

    const ctx: HandlerContext = {
      flags: new Map<string, string | boolean>([
        ['title', '提醒'],
        ['message', '1分钟后回拨'],
        ['delay-sec', '60']
      ]),
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow test stub providing only client.call.
      client: mockClient as unknown as HandlerContext['client'],
      cwd: process.cwd(),
      json: false
    }

    await VOICE_HANDLERS['voice call'](ctx)
    expect(process.exitCode).toBeUndefined()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Scheduled callback (cb_1)'))
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('OnePlus PJZ110 (10.66.66.4)'))
  })

  it('rejects bare value flags such as --delay-sec without a number instead of dialing immediately', async () => {
    const callMock = vi.fn()
    const makeCtx = (flags: Map<string, string | boolean>): HandlerContext => ({
      flags,
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow test stub providing only client.call.
      client: { call: callMock } as unknown as HandlerContext['client'],
      cwd: process.cwd(),
      json: true
    })

    await expect(
      VOICE_HANDLERS['voice call'](
        makeCtx(
          new Map<string, string | boolean>([
            ['title', '提醒'],
            ['delay-sec', true]
          ])
        )
      )
    ).rejects.toThrow(/--delay-sec requires a non-empty value/)

    await expect(
      VOICE_HANDLERS['voice call'](
        makeCtx(
          new Map<string, string | boolean>([
            ['title', '提醒'],
            ['delay-sec', '']
          ])
        )
      )
    ).rejects.toThrow(/--delay-sec requires a non-empty value/)

    await expect(
      VOICE_HANDLERS['voice call'](
        makeCtx(
          new Map<string, string | boolean>([
            ['title', '提醒'],
            ['message', true]
          ])
        )
      )
    ).rejects.toThrow(/--message requires a non-empty value/)

    expect(callMock).not.toHaveBeenCalled()
  })
})
