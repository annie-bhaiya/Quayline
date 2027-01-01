# One order, two potential executors

**Hypothesis.** A durable route assignment reduces duplicate purchase attempts during retries compared with independent executor-local request IDs.

Use a synthetic order service and two in-memory chains. One executor models a treasury queue and the other a delegated vault. No process receives a key. Give the coordinator an opaque order reference, fixed amount, network, route, deadline and revision. Generate two intentional orders with identical transaction fields as a control.

Inject interruptions just before reservation, after the route claim, after submission but before acknowledgment, and during receipt polling. Replay the same timeout schedule with independent local IDs and with a shared atomic claim. Delay one confirmation past expiry. A missing receipt remains unresolved.

For each seed record accepted orders, distinct broadcasts, duplicate fee charges, stranded reservations and time to recovery. Require zero second-route submissions after an ambiguous outcome. Identify liveness costs separately. An executor that never sends anything trivially avoids duplicates, so report successful completions alongside duplicate counts.
