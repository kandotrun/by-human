import assert from "node:assert/strict";
import { check, type CheckResult } from "tla";
import { invariants, model } from "./mcp.ts";

async function explore(source: string, names: string[]) {
  const result = await check({
    source, workers: 1,
    config: "INIT Init NEXT Next INVARIANT " + names.join(" "),
  });
  assert.equal(result.failure, undefined, result.failure?.message);
  assert.equal(result.additionalViolation, undefined);
  assert.deepEqual(result.initialStates, { generated: 1, distinct: 1 });
  return result;
}

function expectTrace(result: CheckResult, name: string, actions: string[]) {
  assert.equal(result.status, "invariant-violation");
  assert.equal(result.violation?.name, name);
  assert.deepEqual(result.violation.trace.map(step => step.action), [undefined, ...actions]);
}

const names = Object.keys(invariants);
assert.equal(names.length, 10);
const full = await explore(model(), names);
if (full.violation) console.dir(full.violation, { depth: null });
assert.equal(full.status, "success");
assert.equal(full.violation, undefined);
assert.equal(full.queuedStates, 0);
assert.deepEqual([full.distinctStates, full.generatedStates, full.depth], [1330, 2557, 24]);
console.log(`MCP: ${full.distinctStates} distinct, ${full.generatedStates} generated, depth ${full.depth}, queue empty`);

const reserve = "Approve Consume Reserve";
const send = reserve + " AcceptReservation Send";
const persist = send + " Receive Persist";
const done = 'run = "completed" /\\ tool = "completed"';
const blocked = 'run = "uncertain" /\\ tool = "uncertain" /\\ reviewed = {}';
const cancelled = 'run = "cancelled" /\\ tool = "none" /\\ sent = {}';
const paths = [
  [persist + " Finish", done],
  ["Stop CancelWait", cancelled],
  ["Stop Crash RecoverWait", cancelled],
  ["Deny Reject", 'run = "failed" /\\ approved = {}'],
  ["WaitTimeout Reject", 'run = "failed" /\\ sent = {}'],
  ["Approve Stop CancelWait", cancelled],
  ["Approve Expire Reject", 'run = "failed" /\\ sent = {}'],
  [reserve + " AcceptReservation Stop CancelReserved", blocked + " /\\ sent = {}"],
  ["Approve Revoke Reject", 'run = "failed" /\\ sent = {}'],
  ["Approve Consume PermitExpired CancelUnsent", cancelled],
  [reserve + " DeadlineDuringCommit Crash RecoverWait", 'run = "cancelled" /\\ tool = "notSent"'],
  [reserve + " Crash RecoverUnknown", blocked + " /\\ sent = {}"],
  [send + " Stop CancelSent", blocked],
  [send + " CallTimeout LateApproval", blocked],
  [send + " Stop Receive Persist Finish", 'run = "cancelled" /\\ tool = "completed"'],
  [send + " Receive Crash RecoverUnknown", blocked],
  [persist + " NextInRun Crash RecoverUnknown", 'run = "uncertain" /\\ priorTool = "completed"'],
  [send + " Crash RecoverUnknown Crash Restart LateApproval Review Crash Restart NewRequest LateA " +
    persist + " Finish", done + ' /\\ priorTool = "uncertain" /\\ reviewed = {"A"} /\\ sent = {"A","B"}'],
];
assert.equal(paths.length, 18);
for (const [path, target] of paths) {
  const steps = path.split(" ");
  const result = await explore(model(steps, target), [...names, "MissingWitness"]);
  expectTrace(result, "MissingWitness", steps.map((name, i) => `Step${i}_${name}`));
  console.log("Reached:", path);
}

// Deliberately broken toy system, separate from the production specification.
const broken = String.raw`---- MODULE Synthetic ----
VARIABLE phase
Init == phase = "ready"
Send == phase = "ready" /\ phase' = "sent"
LoseReceipt == phase = "sent" /\ phase' = "uncertain"
AutoRetry == phase = "uncertain" /\ phase' = "resent"
Next == Send \/ LoseReceipt \/ AutoRetry
NoReplay == phase # "resent"
====`;
expectTrace(await explore(broken, ["NoReplay"]), "NoReplay", ["Send", "LoseReceipt", "AutoRetry"]);
console.log("Expected NoReplay counterexample: Send -> LoseReceipt -> AutoRetry");
