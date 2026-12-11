/**
 * dsh-agent-bus — a Host plugin for DeepSeek Harness.
 *
 * One hub session fans work out to up to `maxWorkers` worker sessions and hears
 * back the moment a worker finishes, because delivery is a push into the target
 * session's inbox rather than a poll on a timer.
 *
 * The plugin exposes four model-facing tools and no UI. It never writes files and
 * holds no state on disk: the registry lives in memory for the life of the Host.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { normalizeConfig } from './lib/config.js'
import { createBus } from './lib/bus.js'
import { resolveSessionId, describeProbes } from './lib/session-id.js'

export const name = 'agent-bus'
export const inject = ['tools']

const jsonOutput = {
  schema: { type: 'json' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

function fail(error) {
  const code = error?.code ?? 'bus-error'
  const message = error instanceof Error ? error.message : String(error)
  return new Error(`${code}: ${message}`)
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)

  ctx.effect(() => {
    const bus = createBus(ctx, cfg)
    const disposers = []

    const register = (tool) => {
      const dispose = ctx.tools.register(tool)
      if (typeof dispose === 'function') disposers.push(dispose)
    }

    register(
      defineTool({
        name: 'bus_join',
        description:
          'Join the cross-session message bus as "hub" or "worker". ' +
          'A hub may message any worker; a worker may message the hub. ' +
          'Call this once per session before send_ing or receiving.',
        parameters: {
          role: {
            type: 'string',
            required: true,
            description: 'Either "hub" (the orchestrator) or "worker" (an executor).',
          },
          label: {
            type: 'string',
            description: 'Short human-readable name, unique among joined sessions.',
          },
        },
        output: jsonOutput,
        async execute(args, exec) {
          const { id, source } = resolveSessionId(exec)
          try {
            const member = bus.join({ id, role: args.role, label: args.label })
            return {
              ...member,
              resolvedFrom: source,
              roster: bus.roster(),
              diagnostics: bus.diagnostics(),
            }
          } catch (error) {
            throw fail(error)
          }
        },
      }),
    )

    register(
      defineTool({
        name: 'bus_send',
        description:
          'Deliver a message into another joined session, which starts a turn there immediately. ' +
          'Returns once accepted — it does not wait for the recipient to answer. ' +
          'Use mode "steer" only to interrupt a turn already in progress.',
        parameters: {
          to: {
            type: 'string',
            required: true,
            description: 'Target session id or joined label.',
          },
          text: {
            type: 'string',
            required: true,
            description: 'Message body. Keep it short; send file paths instead of file contents.',
          },
          mode: {
            type: 'string',
            description: 'Delivery mode: "queue" (default) or "steer".',
          },
        },
        output: jsonOutput,
        async execute(args, exec) {
          const { id } = resolveSessionId(exec)
          try {
            return await bus.send({ fromId: id, to: args.to, text: args.text, mode: args.mode })
          } catch (error) {
            throw fail(error)
          }
        },
      }),
    )

    register(
      defineTool({
        name: 'bus_roster',
        description:
          'List every joined session with its role, label and slot usage, plus delivery diagnostics.',
        parameters: {},
        output: jsonOutput,
        async execute() {
          return { members: bus.roster(), diagnostics: bus.diagnostics() }
        },
      }),
    )

    register(
      defineTool({
        name: 'bus_diag',
        description:
          'Report which Harness capabilities this plugin could resolve: whether the prompt API ' +
          'is reachable, and which execution-context field carried the calling session id. ' +
          'Run this first when a send does nothing.',
        parameters: {},
        output: jsonOutput,
        async execute(_args, exec) {
          const { id, source } = resolveSessionId(exec)
          return {
            sessionId: id,
            resolvedFrom: source,
            probes: describeProbes(),
            capabilities: bus.diagnostics(),
          }
        },
      }),
    )

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* a failed teardown must not mask the others */
        }
      }
    }
  })
}
