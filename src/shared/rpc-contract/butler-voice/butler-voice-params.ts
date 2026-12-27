import * as z from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'

export const ButlerVoiceTargetSchema = lazyZodSchema(() =>
  z
    .object({
      sessionId: z.string().min(1).max(256).optional(),
      worktreeId: z.string().min(1).max(256).optional(),
      botId: z.string().min(1).max(256).optional(),
      agent: z.string().min(1).max(128).optional(),
      paneKey: z.string().min(1).max(256).optional(),
      transcriptPath: z.string().min(1).max(4096).optional(),
      mode: z.enum(['structured', 'bridge', 'bot']).optional(),
      label: z.string().max(256).optional()
    })
    .strict()
)

export const ButlerVoiceSaveConfigParams = lazyZodSchema(() =>
  z
    .object({
      gatewayUrl: z.string().min(1).max(512).optional(),
      apiKey: z.string().max(256).optional(),
      voice: z.string().min(1).max(128).optional(),
      defaultAsrEnabled: z.boolean().optional()
    })
    .strict()
)

export const ButlerVoiceBuildBriefParams = lazyZodSchema(() =>
  z
    .object({
      target: ButlerVoiceTargetSchema
    })
    .strict()
)

export const ButlerVoiceRegisterCallParams = lazyZodSchema(() =>
  z
    .object({
      callId: z.string().min(1).max(128),
      voiceSessionId: z.string().min(1).max(256),
      target: ButlerVoiceTargetSchema
    })
    .strict()
)

export const ButlerVoiceExecuteToolParams = lazyZodSchema(() =>
  z
    .object({
      callId: z.string().min(1).max(128),
      voiceSessionId: z.string().max(256).optional(),
      toolCallId: z.string().min(1).max(128),
      name: z.string().min(1).max(128),
      argumentsJson: z.string().max(64 * 1024),
      target: ButlerVoiceTargetSchema
    })
    .strict()
)

const TranscriptTurnSchema = lazyZodSchema(() =>
  z
    .object({
      role: z.enum(['user', 'assistant']),
      text: z.string().max(32_000),
      playedText: z.string().max(32_000).optional(),
      interrupted: z.boolean().optional(),
      timestamp: z.number().finite()
    })
    .strict()
)

const ToolRecordSchema = lazyZodSchema(() =>
  z
    .object({
      callId: z.string().min(1).max(128),
      toolName: z.string().min(1).max(128),
      argsSummary: z.string().max(1024),
      resultSummary: z.string().max(2048),
      mutated: z.boolean(),
      referenceIds: z.array(z.string().max(256)).max(32),
      executedAt: z.number().finite()
    })
    .strict()
)

export const ButlerVoiceFinishCallParams = lazyZodSchema(() =>
  z
    .object({
      callId: z.string().min(1).max(128),
      startedAt: z.number().finite(),
      endedAt: z.number().finite(),
      target: ButlerVoiceTargetSchema,
      turns: z.array(TranscriptTurnSchema).max(500),
      toolRecords: z.array(ToolRecordSchema).max(200)
    })
    .strict()
)

export const ButlerVoiceEventsSubscribeParams = lazyZodSchema(() =>
  z
    .object({
      callId: z.string().min(1).max(128).optional(),
      role: z.enum(['mobile', 'desktop', 'call']).optional()
    })
    .strict()
)

export const ButlerVoicePlaceCallParams = lazyZodSchema(() =>
  z
    .object({
      title: z.string().trim().min(1).max(256),
      reason: z.string().trim().max(2048).optional(),
      greeting: z.string().trim().max(1024).optional(),
      delaySeconds: z
        .number()
        .finite()
        .min(0)
        .max(7 * 24 * 3600)
        .optional(),
      bypassDnd: z.boolean().optional(),
      bypassDesktopAway: z.boolean().optional(),
      bypassSwitchboardDisabled: z.boolean().optional(),
      sessionId: z.string().min(1).max(256).optional(),
      worktreeId: z.string().min(1).max(256).optional(),
      botId: z.string().min(1).max(256).optional()
    })
    .strict()
)

export const ButlerVoiceSaveSwitchboardConfigParams = lazyZodSchema(() =>
  z
    .object({
      enabled: z.boolean().optional(),
      awayMinMs: z.number().finite().min(0).max(3_600_000).optional(),
      aggregationWindowMs: z.number().finite().min(0).max(120_000).optional(),
      ringTimeoutMs: z.number().finite().min(1_000).max(120_000).optional(),
      dndStartHour: z.number().int().min(0).max(23).optional(),
      dndStartMinute: z.number().int().min(0).max(59).optional(),
      dndEndHour: z.number().int().min(0).max(23).optional(),
      dndEndMinute: z.number().int().min(0).max(59).optional(),
      silenceTimeoutMs: z.number().finite().min(0).max(600_000).optional(),
      silenceConfirmMs: z.number().finite().min(1_000).max(120_000).optional()
    })
    .strict()
)

export const ButlerVoiceCallIdParams = lazyZodSchema(() =>
  z
    .object({
      callId: z.string().min(1).max(128)
    })
    .strict()
)

export const ButlerVoiceSubscribeTaskCallParams = lazyZodSchema(() =>
  z
    .object({
      label: z.string().min(1).max(256),
      sessionId: z.string().min(1).max(256).optional(),
      worktreeId: z.string().min(1).max(256).optional(),
      attentionKey: z.string().min(1).max(256).optional()
    })
    .strict()
)

const CardActionSchema = lazyZodSchema(() =>
  z
    .object({
      id: z.string().min(1).max(128),
      label: z.string().min(1).max(128),
      kind: z.enum(['primary', 'secondary', 'destructive']),
      toolName: z.string().min(1).max(128),
      argumentsJson: z.string().max(16 * 1024)
    })
    .strict()
)

const CompanionCardSchema = lazyZodSchema(() =>
  z
    .object({
      id: z.string().min(1).max(128),
      kind: z.enum(['research', 'items', 'workers', 'summary', 'notice', 'decision']),
      title: z.string().max(256),
      summary: z.string().max(512),
      details: z.string().max(8192).optional(),
      items: z
        .array(
          z
            .object({
              id: z.string().max(128),
              title: z.string().max(256),
              status: z.string().max(64).optional(),
              detail: z.string().max(256).optional()
            })
            .strict()
        )
        .max(32)
        .optional(),
      actions: z.array(CardActionSchema).max(8).optional(),
      createdAt: z.number().finite()
    })
    .strict()
)

export const ButlerVoiceInitiateHandoffParams = lazyZodSchema(() =>
  z
    .object({
      voiceSessionId: z.string().min(1).max(256),
      callId: z.string().min(1).max(128),
      direction: z.enum(['desktop-to-mobile', 'mobile-to-desktop']),
      target: ButlerVoiceTargetSchema,
      turns: z.array(TranscriptTurnSchema).max(500),
      toolRecords: z.array(ToolRecordSchema).max(200),
      companionCards: z.array(CompanionCardSchema).max(32)
    })
    .strict()
)

export const ButlerVoiceClaimHandoffParams = lazyZodSchema(() =>
  z
    .object({
      handoffId: z.string().min(1).max(128),
      claimedBy: z.enum(['desktop', 'mobile'])
    })
    .strict()
)
