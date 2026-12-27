import {
  clampTextByCodePoints,
  MAX_SECRETARY_TOOL_RESULT_CHARS,
  type VoiceToolDefinition
} from './voice-protocol'

export const BUTLER_VOICE_TOOLS: readonly VoiceToolDefinition[] = [
  {
    name: 'read_session_history',
    description:
      '翻看当前会话更早的讨论记录，或按关键词定位历史对话里的具体结论。需要核对前文细节时调用。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选搜索关键词，留空则拉取最近更多轮次' },
        limit: { type: 'integer', description: '返回条数上限，默认 12，最多 30' }
      }
    }
  },
  {
    name: 'search_past_sessions',
    description: '跨项目检索之前聊过的历史会话与结论，适合查昨天或上周讨论过的事项。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索主题或关键词' },
        limit: { type: 'integer', description: '返回会话条数，默认 6，最多 12' }
      },
      required: ['query']
    }
  },
  {
    name: 'read_file_or_artifact',
    description: '读取工作区里的设计文档、代码片段，或列出当前已生成的产物摘要。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read_file', 'list_artifacts'],
          description: 'read_file 读取文件；list_artifacts 列出产物'
        },
        relativePath: {
          type: 'string',
          description: '工作区相对文件路径（read_file 时必填）'
        },
        offset: { type: 'integer', description: '可选字节偏移，读大文件后续片段时用' },
        length: { type: 'integer', description: '可选读取长度，默认 4000' }
      },
      required: ['action']
    }
  },
  {
    name: 'list_and_show_items',
    description: '查看各 Bot 待老板拍板的 Needs you 事项清单，或查看某个具体事项的详情和历史评论。',
    parameters: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: '可选 Bot ID 或名称，留空查全部 Bot' },
        itemRef: { type: 'string', description: '可选事项编号或 UID，填写则查看该项详情' },
        onlyNeedsYou: { type: 'boolean', description: '默认 true，仅看需要老板拍板的事项' }
      }
    }
  },
  {
    name: 'act_on_item',
    description:
      '直接替老板处理待办事项：口头回复评论、标记完成/取消、延后提醒并登记准点回拨（snooze，例如老板说“半小时后再打”）或新建事项。老板意图明确时直接执行，无需机械复述。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['comment', 'status', 'snooze', 'add'],
          description: '操作类型'
        },
        botId: { type: 'string', description: '所属 Bot ID 或名称' },
        itemRef: {
          type: 'string',
          description: '事项编号或 UID（comment/status/snooze 必填）'
        },
        text: { type: 'string', description: '回复正文或新建事项说明' },
        title: { type: 'string', description: '新建事项标题（add 必填）' },
        status: {
          type: 'string',
          enum: ['planned', 'working', 'needs_you', 'waiting', 'done', 'canceled'],
          description: '目标状态（status 操作必填）'
        },
        snoozeMinutes: {
          type: 'integer',
          description: '延后多少分钟提醒（snooze 操作必填，如 30 表示半小时后）'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'manage_workers',
    description:
      '查看后台 Worker 运行进度、读取某 Worker 最新输出、直接回复 Worker 提问或替老板审批 Worker 请求。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'reply', 'approve'],
          description: 'list 查列表；read 读输出；reply 回提问；approve 审批'
        },
        dispatchId: {
          type: 'string',
          description: 'Worker dispatch ID（read/approve 必填）'
        },
        messageId: { type: 'string', description: '提问消息 ID（reply 必填）' },
        body: { type: 'string', description: '回复内容或审批附言' },
        promptId: { type: 'string', description: '审批 prompt ID（approve 必填）' },
        decision: {
          type: 'string',
          enum: ['allow', 'allowForSession', 'deny'],
          description: '审批决定（approve 必填）'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'dispatch_background_research',
    description:
      '当排查跨文件源码、核对历史上下文或深度调研预计超过 5 秒时，派后台只读调研 Worker 异步处理并立即回报 jobId，查完后自动注入当前通话并在空闲间隙轻声提醒。',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: '一句话概括要查的问题' },
        instructions: { type: 'string', description: '需要核查的具体方向和关注点' }
      },
      required: ['topic', 'instructions']
    }
  },
  {
    name: 'send_to_main_agent',
    description:
      '老板意图明确要求立刻开始某项具体开发、修改或跟进动作时，直接向当前主会话下发指令（主 Agent 正在工作时自动排队，绝不粗暴打断）。',
    parameters: {
      type: 'object',
      properties: {
        instruction: {
          type: 'string',
          description: '交给主 Agent 执行的清晰任务说明，包含已敲定的关键决策'
        }
      },
      required: ['instruction']
    }
  },
  {
    name: 'subscribe_task_call',
    description:
      '当老板明确表示“这个跑完打给我”或预约某项普通任务完成后主动致电汇报时调用，将该任务加入总机 P0 急报白名单。',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: '任务简短说明，来电时作为开场汇报主题' },
        sessionId: { type: 'string', description: '可选目标会话 ID，默认当前会话' },
        worktreeId: { type: 'string', description: '可选目标工作区 ID，默认当前工作区' }
      },
      required: ['label']
    }
  },
  {
    name: 'schedule_callback',
    description:
      '当老板要求几分钟或几秒后再打回拨电话（例如“5分钟后打给我提醒开会”“30秒后回拨测试一下”）时调用。默认穿透勿扰时段和电脑在线状态，到点准时响铃。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '回拨提醒主题' },
        reason: { type: 'string', description: '回拨原因或具体要提醒老板的内容' },
        delayMinutes: {
          type: 'number',
          description: '多少分钟后回拨（支持小数；若传了 delaySeconds 则以 delaySeconds 为准）'
        },
        delaySeconds: {
          type: 'integer',
          description: '多少秒后回拨（优先级高于 delayMinutes）'
        },
        greeting: { type: 'string', description: '可选来电接听后的开场白' }
      },
      required: ['title']
    }
  },
  {
    name: 'place_call',
    description:
      '显式向老板手机发起一通秘书总机来电（立即振铃或按 delaySeconds 延迟回拨），默认穿透勿扰与离桌限制，并返回真实设备送达回执。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '来电主题' },
        reason: { type: 'string', description: '来电原因或汇报内容' },
        greeting: { type: 'string', description: '可选接通后的开场白' },
        delaySeconds: { type: 'integer', description: '可选延迟秒数，0 或省略表示立刻拨出' }
      },
      required: ['title']
    }
  },
  {
    name: 'end_voice_call',
    description:
      '当老板明确表示要结束通话（如“行先这样”“挂了吧”“没事了”）时调用：先简短道别，调用后客户端将在播报排空后优雅挂断并自动回写纪要。',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '可选结束说明' }
      }
    }
  }
]

const MUTATING_TOOLS = new Set<string>([
  'act_on_item',
  'dispatch_background_research',
  'send_to_main_agent',
  'subscribe_task_call',
  'schedule_callback',
  'place_call'
])

export function isMutatingToolCall(toolName: string, args: Record<string, unknown>): boolean {
  if (MUTATING_TOOLS.has(toolName)) {
    return true
  }
  if (toolName === 'manage_workers') {
    return args.action === 'reply' || args.action === 'approve'
  }
  return false
}

export function serializeToolResult(payload: unknown): string {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
  if (raw.length <= MAX_SECRETARY_TOOL_RESULT_CHARS) {
    return raw
  }
  const clipped = clampTextByCodePoints(raw, MAX_SECRETARY_TOOL_RESULT_CHARS - 80)
  return JSON.stringify({
    truncated: true,
    preview: clipped,
    note: '输出已按语音工具预算截断，如需更多细节请缩小查询范围。'
  })
}
