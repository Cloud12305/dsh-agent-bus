# dsh-agent-bus

**Cross-session message bus for DeepSeek Harness.**
One hub session dispatches work to up to N worker sessions, and hears back the moment a worker finishes — no polling timer, no copy-paste between windows.

```
        ┌──────────┐
        │   hub    │  orchestrator: dispatch, review, merge
        └────┬─────┘
     ┌───────┼────────┐
     ▼       ▼        ▼
  worker   worker   worker     each owns its own context
     │       │        │
     └───────┴────────┘
      push, not poll
```

> **Status: alpha (0.1.0).** Verified against Harness `0.2.1-rc.5`. Read
> [Security](#security--read-this-first) before you enable it on a machine that
> holds credentials.

### Verification status

What has actually been checked, on a real Harness install:

| Integration point | Status |
|---|---|
| Module loads; no `deepseek-ai/*` import fails at activation | **verified** (live host, 2026-12-11) |
| `apply()` runs and the five tools register | **verified** (live host) |
| `sessionController` is reachable from the plugin | **verified** — it mounts a few seconds *after* activation, so delivery is resolved lazily on each call |
| The `prompt` request shape is accepted | **verified** — a probe against a bogus session id returned `session/not-found`, not a validation error |
| Which execution-context field carries the session id | **verified** — `exec.agent.session.id` (the third probe); `bus_diag` reports which one matched |
| A real message wakes a live session | **verified end to end** — an idle session received the injection, started turn 2, called `bus_send` back, and the hub got the reply |

The end-to-end run produced this in the target session's log:

```
turn/end            turn 1 completed (session idle)
agent/inbox/spliced the bus message, target: next-turn
turn/start          turn 2          <- the wake
user/message        "[bus] main -> ..."
assistant/message   bus_send({ to: "main", text: "PONG-BUS-OK" })
turn/end            turn 2 completed
```

---

## Why

Harness subagents are scoped to one session: their results report back to the
parent that spawned them, and the parent's context carries the cost. When each
branch of the work is large enough to deserve its own long-lived session —
its own history, its own compaction, its own model — subagents stop fitting.

Separate top-level sessions solve the context problem and create a messaging
problem: they cannot talk to each other. The usual workaround is a shared
directory plus a timer that wakes each session every few minutes. That works,
but it is minutes late and burns a turn per poll.

This plugin closes that gap with the Harness's own session controller: an
operation that puts a message into a session's inbox and starts a turn there.

## How it works

Delivery calls the session controller's `prompt` operation:

```js
prompt(
  {
    requestId,                     // idempotency key
    sessionId,
    mode: 'queue' | 'steer',       // queue = next turn; steer = interrupt current turn
    content: [{ type: 'text', text }],
  },
  signal,                          // a real AbortSignal; the controller calls throwIfAborted()
)
```

* `queue` appends to the target inbox and starts a turn when the target is idle.
* `steer` interrupts a running turn at its next step boundary.
* `requestId` makes a retry a no-op instead of a duplicate message.

The plugin adds a registry, a rate limiter, a message cap, and a fixed
agent-origin marker on top of that one primitive.

**Auto-forward.** When a joined worker's turn ends, the plugin relays that
worker's last text to the hub by itself. The worker no longer has to remember to
call `bus_send`, which was the main reliability gap of a model-driven report.
`bus_diag().observed` counts session events, turn ends, forwards and skips, so a
wiring failure shows up as a number instead of as silence.

## Requirements

* DeepSeek Harness with the `ctx.sessionController.prompt` operation available.
  It is mounted by the **web/desktop** bundle; a `headless` profile does not have
  it, so the plugin loads there but cannot deliver. Run `bus_diag` to confirm.
* **Top-level sessions only.** The session controller fences subagent-owned
  sessions out of `prompt`: a subagent can call `bus_join`, but delivery to it
  fails with `subagent-not-addressable`. Run each worker as its own conversation.
* Node.js 22+ (the package is ESM and uses `node:test` for its own tests).
* A profile whose `.dsh` patch you can edit.

## Install

This package is a **bundle**: `package.json` declares `dsh.bundle.patch` and
`cordis.patch.yml` inserts one Host plugin row.

### Through the plugin manager

Install the bundle from this directory with the Harness plugin manager
(`install_bundle`, target = this absolute path). The row `agent-bus` appears in
the profile and survives restart.

### By hand

Append to the profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: agent-bus
      name: dsh-agent-bus
      config:
        maxWorkers: 3
```

and make the package resolvable from that profile's `node_modules`.

> Profiles managed by the desktop app cannot be edited with the `dsh` CLI
> (`profile "desktop" is managed exclusively by the Electron application`).
> Use the plugin manager, or develop against a separate profile.

## Configuration

All fields optional.

| Field | Default | Meaning |
|---|---|---|
| `prefix` | `[bus]` | Marker at the head of every relayed message. |
| `maxWorkers` | `3` | How many worker sessions may join. The hub takes no slot. Range 1–32. |
| `allowWorkerToWorker` | `false` | When false, a worker may only address the hub. |
| `rateLimitPerMinute` | `20` | Global outbound budget per rolling minute. `0` disables it. |
| `maxMessageBytes` | `16384` | Byte cap for one message (UTF-8). |
| `annotate` | `true` | Append a fixed caution line marking the message as agent-origin. |
| `autoForward` | `true` | When a worker's turn ends, relay its final answer to the hub automatically. |
| `forwardMaxChars` | `4000` | Character cap for an auto-forwarded answer; longer text is truncated. |
| `forwardCooldownMs` | `2000` | Minimum gap between two auto-forwards from the same worker. |
| `allowSpawn` | `true` | Let the hub create worker sessions with `bus_spawn`. |
| `maxSpawned` | `3` | Upper bound on sessions the plugin may create in one run. |
| `coalesceWindowMs` | `0` | Merge consecutive sends to one worker within this window. `0` disables merging. |
| `dryRun` | `false` | Deliver nothing; return a preview instead. Use this to test wiring safely. |

Invalid values fail activation with one error listing every problem, rather than
failing at the first message.

## Tools

| Tool | Purpose |
|---|---|
| `bus_join(role, label?)` | Join as `hub` or `worker`. Call once per session. |
| `bus_leave(target?)` | Leave, or remove another member. The hub may evict any member; a worker only itself. Frees a slot. |
| `bus_spawn(label, cwd?, workspaceId?, preset?)` | Create a new top-level session in the hub's workspace and bootstrap it as a worker. |
| `bus_send(to, text, mode?, priority?)` | Deliver to a joined session by id or label. `priority: "urgent"` means steer. Returns on acceptance, not on reply. |
| `bus_recall(to)` | Remove bus messages still queued for a session. Never removes a message the operator typed. |
| `bus_roster()` | List joined sessions, roles, labels, slot usage. |
| `bus_diag()` | Report whether the prompt API resolved and which context field carried the session id. |

## Quick start

1. **Hub session.** `bus_join(role: "hub", label: "main")`
2. **Each worker session.** `bus_join(role: "worker", label: "frontend")`
3. **Dispatch.** In the hub: `bus_send(to: "frontend", text: "<task brief>")`
4. **Work.** The worker session starts a turn on its own, does the work, and calls
   `bus_send(to: "main", text: "<8-line report>")`.
5. **Review.** The hub starts a turn with the report in its inbox.

Start with `dryRun: true` and confirm each step returns the preview you expect
before switching it off.

## Security — read this first

**Relayed messages arrive as user messages.** The Harness message-source enum is
`user | model | tool | system-prompt | model-selection | runtime-context |
working-directory | user-approval | ptc-mode | tool-registry | user-rpc`. There is
no `agent` source. A receiving session therefore cannot distinguish, at the
protocol level, a message from another AI from a message typed by you.

That is a real capability, and a real hazard. A worker that trusts hub messages
as operator instructions can be talked into actions you never approved, and a
loop between two sessions can spend tokens indefinitely.

Mitigations this plugin applies:

* a fixed `[bus]` prefix plus a caution line on every message (`annotate`);
* star topology — worker-to-worker is off by default;
* a message size cap and a global rate limit;
* an explicit registry, so only joined sessions are addressable;
* `dryRun` to inspect wiring without delivering anything.

Mitigations you must apply:

* keep `allowWorkerToWorker: false` unless you have thought hard about it;
* keep destructive operations behind your permission policy — a bus message must
  never be accepted as approval;
* run agents on a machine and with credentials you would give those agents
  directly, because that is effectively what you are doing;
* keep `maxWorkers` small; coordination cost grows faster than throughput.

If your Harness build gains an agent-origin message source, prefer it over the
text marker.

## Limitations

* **In-memory registry.** Restarting the Host clears joined sessions; they must
  `bus_join` again. There is no persistence and no queue across restarts.
* **Top-level sessions only.** A delegated subagent can join the registry but
  cannot be a delivery target; the session controller rejects it. This is a
  platform boundary, not a missing feature.
* **Best-effort session id.** The execution context does not expose one stable
  field name across builds; `lib/session-id.js` probes several shapes and
  `bus_diag` reports which one matched.
* **No delivery receipts.** `bus_send` reports acceptance, not that the target
  read or acted on the message.
* **No UI.** This version is Host-only; roster inspection is a tool call.
* **Alpha.** Tool names and config fields may change before 1.0.

## Roadmap

* auto-forward a worker's turn-end summary to the hub (event-driven, no model call);
* a sidebar panel showing slots, status, and the last report per worker;
* delivery receipts via inbox projections;
* persistence of the registry across restarts;
* per-pair rate limits and message depth counters to make loops impossible.

## Development

```sh
node --test        # 17 tests, no Harness required
```

The tests cover config validation, slot accounting, delivery shape (prefix,
annotation, request id, mode), worker-to-worker refusal, rate limiting, size
capping, `dryRun`, the missing-API path, plus an integration test that imports
`index.js`, applies it to a fake Host and drives join → send end to end.

**Do not import `deepseek-ai/*` from this package.** A plugin installed into a
profile resolves modules from its own directory, not from the Harness
installation, so a bare import fails at activation with `ERR_MODULE_NOT_FOUND`.
Register tools with the plain-object form and raw JSON Schema instead, and reach
Host services through `ctx.get(name)` so a profile without them still loads.

Paths and layout:

```
index.js            apply(ctx, config): registers the five tools
lib/config.js       defaults, validation
lib/bus.js          registry, rate limiter, delivery
lib/session-id.js   execution-context probe
cordis.patch.yml    the bundle row
locale/{en,zh}.json plugin manager title and description
```

## License

MIT — see [LICENSE](./LICENSE).
