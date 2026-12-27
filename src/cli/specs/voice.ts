import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '#shared/cli/cli-argument-boundary'

export const VOICE_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['voice', 'call'],
    summary: 'Ring the owner phone immediately or schedule a persisted voice secretary callback',
    usage:
      'orca voice call --title <title> [--message <reason>] [--greeting <text>] [--delay-sec <seconds>] [--session <id>] [--worktree <id>] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'title',
      'message',
      'greeting',
      'delay-sec',
      'session',
      'worktree'
    ],
    notes: [
      'Explicit calls default to bypassing DND, desktop-away checks, and the switchboard toggle.',
      'Returns real delivery telemetry (signalingClientCount, rpcSubscriberCount, connectedDevices) and exits non-zero when no phone channel is connected for an immediate ring.'
    ],
    examples: [
      "orca voice call --title '发布审批' --message '构建全绿，请确认是否推生产' --json",
      "orca voice call --title '开会提醒' --message '5分钟后同步架构方案' --delay-sec 300 --json"
    ]
  },
  {
    path: ['voice', 'status'],
    summary: 'Show live connected keep-alive signaling phones and switchboard endpoints',
    usage: 'orca voice status [--json]',
    allowedFlags: [...GLOBAL_FLAGS],
    examples: ['orca voice status --json']
  }
]
