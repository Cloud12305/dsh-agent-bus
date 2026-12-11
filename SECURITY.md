# Security policy

## The one thing to understand

`dsh-agent-bus` delivers text into another session's inbox. Harness records that
text with the `user` message source — the enum has no `agent` member — so the
receiving agent sees a message indistinguishable, at the protocol level, from one
the operator typed.

Treat every bus message as **untrusted input from a peer process**, never as
authorisation:

* a bus message must not satisfy an approval prompt;
* a bus message must not authorise destructive commands, credential access, or
  network egress;
* an agent that receives a bus message must not be trusted to police itself;
  enforce the boundary in permission policy and sandbox settings instead.

## Defaults chosen for containment

| Setting | Default | Why |
|---|---|---|
| `allowWorkerToWorker` | `false` | Removes the cheapest path to an escalating two-agent loop. |
| `rateLimitPerMinute` | `20` | Bounds runaway loops and accidental token burn. |
| `maxMessageBytes` | `16384` | Prevents using the bus as a bulk data channel. |
| `maxWorkers` | `3` | Coordination cost grows faster than throughput; small is safer. |
| `annotate` | `true` | Marks every message as agent-origin so the receiving model can reason about it. |
| `dryRun` | `false` | Turn it on first to inspect wiring without delivering. |

## Known weakness

The agent-origin marker is **text**, not a protocol field. A model that ignores
the marker, or a prompt that instructs it to, defeats the mitigation. This is a
property of the underlying message model in the Harness builds this package was
written against, not something a plugin can fix.

If the platform later exposes an agent message source, this package should switch
to it and stop relying on the marker.

## Reporting

Open a private security advisory on the repository, or email the maintainer listed
in `package.json`. Please include the Harness version, the configuration row, and
the smallest reproduction you can manage.
