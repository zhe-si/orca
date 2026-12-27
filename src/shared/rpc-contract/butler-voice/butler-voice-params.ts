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
      callId: z.string().min(1).max(128).optional()
    })
    .strict()
)
