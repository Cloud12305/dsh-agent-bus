/**
 * Resolve the session id that owns the current tool call.
 *
 * The tool execution context does not publish one stable field name across
 * Harness builds, so this probes the plausible shapes in order and reports which
 * one matched. `bus_diag` surfaces that fact, which turns an otherwise silent
 * integration failure into a one-line diagnosis.
 */

const PROBES = [
  ['exec.session.id', (exec) => exec?.session?.id],
  ['exec.sessionId', (exec) => exec?.sessionId],
  ['exec.agent.session.id', (exec) => exec?.agent?.session?.id],
  ['exec.agent.sessionId', (exec) => exec?.agent?.sessionId],
  ['exec.agent.session.header.id', (exec) => exec?.agent?.session?.header?.id],
]

export function resolveSessionId(exec) {
  for (const [source, read] of PROBES) {
    let value
    try {
      value = read(exec)
    } catch {
      continue
    }
    if (typeof value === 'string' && value.length > 0) {
      return { id: value, source }
    }
  }
  return { id: null, source: null }
}

export function describeProbes() {
  return PROBES.map(([source]) => source)
}
