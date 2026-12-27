# Voice Secretary Calls

Use `ORCA voice call` when the owner explicitly asks you to ring their phone now, wake them up, or schedule a timed callback reminder.

```text
ORCA voice call --title '<short headline>' --message '<what to tell the owner>' --json
ORCA voice call --title '<reminder>' --message '<details>' --delay-sec 300 --json
ORCA voice call --title '<headline>' --message '<details>' --session <sessionId> --json
ORCA voice status --json
```

- Explicit `voice call` invocations bypass Do-Not-Disturb, desktop-away checks, and the passive switchboard toggle by default, ringing immediately with zero aggregation delay.
- When `--delay-sec <n>` is greater than `0`, the callback is persisted on disk and survives Orca restarts, ringing on time at the scheduled timestamp.
- Always check the JSON receipt (`result.ok`, `result.status`, `result.signalingClientCount`, `result.rpcSubscriberCount`, `result.warning`, `result.error`):
  - If an immediate call returns `ok: false` (`status: "no_device"`), no phone keep-alive signaling socket or foreground RPC subscriber is connected—report the exact error clearly instead of claiming the phone rang.
  - If `result.warning` is set (for example `signalingClientCount === 0` with foreground RPC only), mention the warning so the owner knows background/lock-screen ringing needs the Android keep-alive channel connected.
- Pass `--greeting '<spoken opener>'` when you want a custom spoken opening line on answer.
