/**
 * dsh-agent-bus — a Host plugin for DeepSeek Harness.
 *
 * One hub session fans work out to up to `maxWorkers` worker sessions and hears
 * back the moment a worker finishes, because delivery is a push into the target
 * session's inbox rather than a poll on a timer.
 *
 * Tool registration deliberately uses the plain-object form and raw JSON Schema,
 * with no import from `deepseek-ai/*`. A plugin installed into a profile cannot
 * resolve those packages: module resolution starts at the plugin directory, not
 * at the Harness installation, so a bare import fails at activation.
 */

import { normalizeConfig } from './lib/config.js'
import { createBus } from './lib/bus.js'
import { resolveSessionId, describeProbes } from './lib/session-id.js'

export const name = 'agent-bus'
export const inject = ['tools']

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
}

function renderText(_args, value) {
  return [{ type: 'text', text: String(value?.text ?? '') }]
}

function defineBusTool({ name, description, parameters, run }) {
  return {
    name,
    description,
    parameters,
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      try {
        const payload = await run(args ?? {}, exec)
        return { text: JSON.stringify(payload, null, 2) }
      } catch (error) {
        const code = error?.code ?? 'bus-error'
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`${code}: ${message}`)
      }
    },
  }
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const bus = createBus(ctx, cfg)

  const tools = [
    defineBusTool({
      name: 'bus_join',
      description:
        'Join the cross-session message bus as "hub" or "worker". ' +
        'A hub may message any worker; a worker may message the hub. ' +
        'Call once per session before sending.',
      parameters: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            enum: ['hub', 'worker'],
            description: 'The orchestrator (hub) or an executor (worker).',
          },
          label: {
            type: 'string',
            description: 'Short name unique among joined sessions; used as the send address.',
          },
        },
        required: ['role'],
        additionalProperties: false,
      },
      async run(args, exec) {
        const { id, source } = resolveSessionId(exec)
        const member = bus.join({ id, role: args.role, label: args.label })
        return { ...member, resolvedFrom: source, roster: bus.roster(), diagnostics: bus.diagnostics() }
      },
    }),

    defineBusTool({
      name: 'bus_spawn',
      description:
        'Create a new top-level session and put it on the bus as a worker. ' +
        'This opens a real conversation (visible in the UI), not a subagent. ' +
        'The new session bootstraps itself with bus_join; check bus_roster before the first send.',
      parameters: {
        type: 'object',
        properties: {
          label: { type: 'string', description: 'Address for the new worker, unique on the bus.' },
          cwd: {
            type: 'string',
            description:
              'Working directory, used only when no workspace resolves. Mutually exclusive with workspaceId.',
          },
          workspaceId: {
            type: 'string',
            description:
              'Workspace to group the new session into. Defaults to the hub session\u2019s workspace.',
          },
          preset: { type: 'string', description: 'Optional agent preset id for the new session.' },
        },
        required: ['label'],
        additionalProperties: false,
      },
      async run(args, exec) {
        return bus.spawn({
          label: args.label,
          cwd: args.cwd,
          workspaceId: args.workspaceId,
          preset: args.preset,
          signal: exec?.signal,
        })
      },
    }),

    defineBusTool({
      name: 'bus_leave',
      description:
        'Leave the bus, or remove another joined session. The hub may remove any member; ' +
        'a worker may remove only itself. Frees a worker slot — use it when a worker is done.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Label or session id to remove. Omit to remove the calling session.',
          },
        },
        additionalProperties: false,
      },
      async run(args, exec) {
        const { id } = resolveSessionId(exec)
        return bus.leave({ id, target: args.target })
      },
    }),

    defineBusTool({
      name: 'bus_send',
      description:
        'Deliver a message into another joined session, which starts a turn there immediately. ' +
        'Returns once accepted — it does not wait for the recipient to answer. ' +
        'Use mode "steer" only to interrupt a turn already in progress.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Target session id or joined label.' },
          text: {
            type: 'string',
            description: 'Message body. Keep it short; send file paths instead of file contents.',
          },
          mode: {
            type: 'string',
            enum: ['queue', 'steer'],
            description: 'Delivery mode. Defaults to queue, or to steer when priority is urgent.',
          },
          priority: {
            type: 'string',
            enum: ['normal', 'urgent'],
            description:
              'urgent maps to steer (interrupts the current turn); normal maps to queue. Ignored when mode is set.',
          },
        },
        required: ['to', 'text'],
        additionalProperties: false,
      },
      async run(args, exec) {
        const { id } = resolveSessionId(exec)
        const mode = args.mode ?? (args.priority === 'urgent' ? 'steer' : 'queue')
        return bus.send({ fromId: id, to: args.to, text: args.text, mode, signal: exec?.signal })
      },
    }),

    defineBusTool({
      name: 'bus_recall',
      description:
        'Remove bus messages still queued for a session and not yet claimed by a turn. ' +
        'Only messages this plugin sent are removed — never a message the operator typed. ' +
        'Messages a running turn already claimed cannot be recalled; interrupt instead.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Target session id or joined label.' },
        },
        required: ['to'],
        additionalProperties: false,
      },
      async run(args, exec) {
        return bus.recall({ to: args.to, signal: exec?.signal })
      },
    }),

    defineBusTool({
      name: 'bus_roster',
      description: 'List every joined session with its role, label and slot usage, plus delivery diagnostics.',
      parameters: { type: 'object', properties: {} },
      async run() {
        return { members: bus.roster(), diagnostics: bus.diagnostics() }
      },
    }),

    defineBusTool({
      name: 'bus_diag',
      description:
        'Report which Harness capabilities this plugin resolved: whether the prompt API is reachable, ' +
        'and which execution-context field carried the calling session id. ' +
        'Run this first when a send does nothing.',
      parameters: { type: 'object', properties: {} },
      async run(_args, exec) {
        const { id, source } = resolveSessionId(exec)
        return {
          sessionId: id,
          resolvedFrom: source,
          probes: describeProbes(),
          capabilities: bus.diagnostics(),
        }
      },
    }),
  ]

  let registered = 0
  for (const tool of tools) {
    try {
      ctx.tools.register(tool)
      registered += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        ctx.logger?.error?.(`[agent-bus] ${tool.name} not registered: ${message}`)
      } catch {
        /* logging must not mask registration failure */
      }
    }
  }

  if (registered === 0) {
    throw new Error('dsh-agent-bus: no tool could be registered; is ctx.tools mounted?')
  }

  // One line at activation. Delivery is resolved lazily, because the session
  // controller mounts after plugin activation in the web/desktop composition;
  // bus_diag reports the same fact from inside a session.
  // Auto-forward: when a worker's turn ends, the plugin relays that worker's
  // final answer to the hub on its own. Without this the worker has to remember
  // to call bus_send, and a forgotten call looks exactly like work in progress.
  let observing = false
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('session/event', (session, event) => {
        try {
          bus.observe(session, event)
        } catch {
          /* observation must never break the turn it is watching */
        }
      })
      observing = true
    } catch {
      /* older builds may not expose the event; bus_send still works */
    }
  }

  console.log(
    `[agent-bus] ready · tools=${registered} · delivery=lazy · auto-forward=${observing ? 'on' : 'unavailable'}`,
  )
}
