/**
 * Configuration for dsh-agent-bus.
 *
 * Every field is optional. `normalizeConfig` merges defaults, validates types and
 * ranges, and throws a single error listing every problem so a bad row fails at
 * activation instead of at the first message.
 */

export const DEFAULTS = Object.freeze({
  /** Marker placed at the head of every relayed message. */
  prefix: '[bus]',
  /** Upper bound on worker sessions that may join. The hub does not consume a slot. */
  maxWorkers: 3,
  /** When false, a worker may not address another worker. */
  allowWorkerToWorker: false,
  /** Global outbound message budget per rolling minute. 0 disables the limit. */
  rateLimitPerMinute: 20,
  /** Byte cap for one relayed message (UTF-8). */
  maxMessageBytes: 16384,
  /** Append a fixed caution line marking the message as agent-origin, not human. */
  annotate: true,
  /** When true, nothing is delivered; sends return a preview instead. */
  dryRun: false,
  /** Forward a worker's final answer to the hub automatically when its turn ends. */
  autoForward: true,
  /** Character cap for an auto-forwarded answer; longer text is truncated. */
  forwardMaxChars: 4000,
  /** Minimum gap between two auto-forwards from the same worker, in milliseconds. */
  forwardCooldownMs: 2000,
  /** Let the hub create worker sessions itself instead of the operator opening them. */
  allowSpawn: true,
  /** Upper bound on sessions this plugin may create in one run. */
  maxSpawned: 3,
  /**
   * Merge consecutive sends to the same worker within this window into one
   * message. 0 disables merging, which is the default: buffering changes when a
   * message arrives, so it has to be an explicit choice.
   */
  coalesceWindowMs: 0,
})

const ROLES = ['hub', 'worker']
const MODES = ['queue', 'steer']

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const cfg = { ...DEFAULTS, ...input }
  const errors = []

  if (typeof cfg.prefix !== 'string' || cfg.prefix.length === 0) {
    errors.push('prefix must be a non-empty string')
  }
  if (!Number.isInteger(cfg.maxWorkers) || cfg.maxWorkers < 1 || cfg.maxWorkers > 32) {
    errors.push('maxWorkers must be an integer between 1 and 32')
  }
  if (typeof cfg.allowWorkerToWorker !== 'boolean') {
    errors.push('allowWorkerToWorker must be a boolean')
  }
  if (!Number.isInteger(cfg.rateLimitPerMinute) || cfg.rateLimitPerMinute < 0) {
    errors.push('rateLimitPerMinute must be an integer >= 0')
  }
  if (!Number.isInteger(cfg.maxMessageBytes) || cfg.maxMessageBytes < 256) {
    errors.push('maxMessageBytes must be an integer >= 256')
  }
  if (typeof cfg.annotate !== 'boolean') {
    errors.push('annotate must be a boolean')
  }
  if (typeof cfg.dryRun !== 'boolean') {
    errors.push('dryRun must be a boolean')
  }
  if (typeof cfg.autoForward !== 'boolean') {
    errors.push('autoForward must be a boolean')
  }
  if (!Number.isInteger(cfg.forwardMaxChars) || cfg.forwardMaxChars < 200) {
    errors.push('forwardMaxChars must be an integer >= 200')
  }
  if (!Number.isInteger(cfg.forwardCooldownMs) || cfg.forwardCooldownMs < 0) {
    errors.push('forwardCooldownMs must be an integer >= 0')
  }
  if (typeof cfg.allowSpawn !== 'boolean') {
    errors.push('allowSpawn must be a boolean')
  }
  if (!Number.isInteger(cfg.maxSpawned) || cfg.maxSpawned < 0) {
    errors.push('maxSpawned must be an integer >= 0')
  }
  if (!Number.isInteger(cfg.coalesceWindowMs) || cfg.coalesceWindowMs < 0) {
    errors.push('coalesceWindowMs must be an integer >= 0')
  }

  if (errors.length > 0) {
    throw new Error(`dsh-agent-bus: invalid config — ${errors.join('; ')}`)
  }
  return Object.freeze(cfg)
}

export function isValidRole(value) {
  return ROLES.includes(value)
}

export function isValidMode(value) {
  return value === undefined || MODES.includes(value)
}

export { ROLES, MODES }
