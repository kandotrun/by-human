# MCP approval and recovery

From this directory, use Node 26 (tested on 26.15.1). Node 22.23.4 lacks
`Uint8Array.toBase64`. The standalone lockfile pins the dev-only
[tla 0.0.23](https://github.com/aidenybai/tla-ts) (MIT) and its
`@typescript/typescript6` 6.0.2 dependency.

```sh
npm ci --ignore-scripts
npm test
```

`mcp.ts` builds a TLA+ module from TypeScript guarded updates. Unmentioned
variables keep their values. `check.ts` runs the package's checker with one
worker and no search bound. The full run must report success, one initial
state, 1,330 distinct states, 2,557 generated states, depth 24 and an empty
queue. Review changes to these counts when changing the model.

Each of 18 separate reachability checks restricts the same actions to a
named path. An index allows repeated actions. The checker must refute
`MissingWitness` at the requested endpoint with the exact action trace.
For example, a crash after sending A can lead through recovery, another
restart, a late approval, owner review and a fresh request to a completed
B. A retains its uncertain receipt. Other paths include cancellation before
approval, timeout, and completion despite a Stop racing receipt storage.
A separate deliberately broken toy must violate `NoReplay` via
`Send → LoseReceipt → AutoRetry`. Errors, missing paths or other violations
fail the job.

## Scope and correspondence

The starting point is a committed `mcp.authorizing` event. One conversation
has a single runner and up to two step-up calls. A and B stand for distinct
(run ID, call ID) pairs with fixed server, tool and arguments. B can follow
A's receipt in the same run or start in a new owner request. Entering a new
wait assumes a valid grant, renewed as needed after restart. The finite
control graph permits repeated crashes and recovery cycles.

| Model | Implementation |
| --- | --- |
| Volatile `pc` and `proof` | [Gate](../server/src/passgrant.rs) serializes competing decisions and consumes a proof for the exact call. Time is abstracted as expiry, timeout or revocation. Revocation is serialized with reservation. A crash drops pending decisions, permits and uncommitted results. |
| Durable `run`, `tool`, `stopped`, `reviewed` and prior records | [DurableSink](../server/src/runner.rs) and [Store](../server/src/store.rs) commit intent before [execution](../server/src/engine.rs). `notSent` represents a deleted reservation plus the event after the second deadline check. Stop blocks new reservations. An accepted reservation can race cancellation. A definitive receipt can still commit. |
| Recovery and review | `finish` and `recover_interrupted` preserve uncertainty for outstanding intents. Recovery cancels an interrupted wait without executions, but retains review if the run already has a receipt. `resolve_uncertain` records owner review. `BLOCKING_WORK` gates new input. Review never changes the original outcome. |
| Observer history | Sets of decisions, sends, uncertain calls and human reviews plus error flags monitor the transitions independently of the application guards. They survive crashes only for checking. |

See [MCP behavior](../docs/mcp.md) and the Rust contracts in
[passgrant](../server/src/passgrant/tests.rs), [MCP](../server/tests/mcp_runtime.rs),
[storage](../server/tests/postgres_store.rs) and [HTTP](../server/tests/http_runtime.rs).
The model assumes atomic database transactions and exclusive runner ownership.
It abstracts cryptography to opaque matching identities and decision outcomes.
It checks safety and existence of paths within this domain. It does not prove
progress, arbitrary batch sizes, semantic equivalence of different requests,
remote effects, cryptographic correctness or Rust implementation equivalence.
