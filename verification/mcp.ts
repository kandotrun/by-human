// Generate TLA+ actions from guarded, simultaneous updates. Each action frames
// every omitted variable, including durable data across a process crash.
const t = String.raw;
const initial = {
  // PostgreSQL projection. Retain A's record when moving on to B.
  op: '"A"', run: '"running"', tool: '"none"', stopped: 'FALSE',
  priorRun: '"none"', priorTool: '"none"', reviewed: '{}',
  // Process-local control and the opaque identity of the offered approval.
  pc: '"waiting"', proof: '"none"',
  // Observer history only. Never used to authorize a transition.
  approved: '{}', denied: '{}', sent: '{}', unknown: '{}',
  humanReviews: '{}', replay: 'FALSE', wrongApproval: 'FALSE',
};

type Update = Partial<Record<keyof typeof initial, string>>;
type Action = { guard: string, update: Update };
const step = (guard: string, update: Update): Action => ({ guard, update });
const close = { pc: '"idle"', proof: '"none"' };
const uncertain = {
  ...close, run: '"uncertain"', unknown: t`unknown \cup {op}`,
  tool: 'IF tool = "started" THEN "uncertain" ELSE tool',
};
const waiting = 'pc = "waiting"';
const beforeIntent = t`pc \in {"waiting","decided","permit","rejected"}`;
const actions: Record<string, Action> = {
  // Both decisions compete for one pending record. A stale A response
  // offered to B is discarded before it can become a permit.
  Approve: step(waiting, {
    pc: '"decided"', proof: 'op', approved: t`approved \cup {op}`,
  }),
  Deny: step(waiting, { pc: '"rejected"', denied: t`denied \cup {op}` }),
  LateA: step(t`op = "B" /\ pc = "waiting" /\ priorTool # "none"`, {
    proof: '"A"',
  }),
  Consume: step(t`pc \in {"waiting","decided"} /\ proof = op`, { pc: '"permit"' }),
  Revoke: step(t`pc \in {"waiting","decided"}`, { pc: '"rejected"' }),
  WaitTimeout: step(waiting, { pc: '"rejected"' }),
  Expire: step('pc = "decided"', { pc: '"rejected"' }),
  PermitExpired: step('pc = "permit"', { pc: '"unsent"' }),
  CancelUnsent: step('pc = "unsent"', { ...close, run: '"cancelled"' }),
  Reject: step('pc = "rejected"', {
    ...close, run: 'IF stopped THEN "cancelled" ELSE "failed"',
  }),
  Stop: step(t`run = "running" /\ ~stopped /\ pc # "down"`, { stopped: 'TRUE' }),
  CancelWait: step(t`stopped /\ ${beforeIntent}`, { ...close, run: '"cancelled"' }),

  // The gate mutex covers reservation. The second deadline check can
  // compensate a slow commit while the caller still knows it never sent.
  Reserve: step(t`pc = "permit" /\ ~stopped`, {
    tool: '"started"', pc: '"committed"', wrongApproval: 'proof # op',
  }),
  DeadlineDuringCommit: step('pc = "committed"', {
    tool: '"notSent"', pc: '"unsent"',
  }),
  AcceptReservation: step('pc = "committed"', { pc: '"ready"', proof: '"none"' }),
  Send: step('pc = "ready"', {
    pc: '"sent"', sent: t`sent \cup {op}`, replay: t`op \in sent \/ op \in unknown`,
  }),
  CancelReserved: step(t`pc = "ready" /\ stopped`, uncertain),
  CancelSent: step(t`pc = "sent" /\ stopped`, uncertain),
  CallTimeout: step('pc = "sent"', uncertain),
  Receive: step('pc = "sent"', { pc: '"received"' }),
  Persist: step('pc = "received"', { pc: '"persisted"', tool: '"completed"' }),
  Finish: step('pc = "persisted"', {
    ...close, run: 'IF stopped THEN "cancelled" ELSE "completed"',
  }),

  // Recovery reads only committed state. An earlier receipt in this same
  // run prevents interrupted_before_dispatch from returning true.
  Crash: step('pc # "down"', { pc: '"down"', proof: '"none"' }),
  Restart: step(t`pc = "down" /\ run # "running"`, { pc: '"idle"' }),
  RecoverWait: step(t`pc = "down" /\ run = "running" /\ NoExecution`, {
    ...close, run: '"cancelled"',
  }),
  RecoverUnknown: step(t`pc = "down" /\ run = "running" /\ ~NoExecution`, uncertain),
  LateApproval: step(t`pc = "idle" /\ run = "uncertain" /\ op \notin reviewed`, {}),
  Review: step(t`pc = "idle" /\ run = "uncertain" /\ op \notin reviewed`, {
    humanReviews: t`humanReviews \cup {op}`, reviewed: t`reviewed \cup {op}`,
  }),
  NextInRun: step(t`pc = "persisted" /\ op = "A" /\ ~stopped`, {
    op: '"B"', priorRun: '"same"', priorTool: 'tool', tool: '"none"', pc: '"waiting"',
  }),
  NewRequest: step(t`pc = "idle" /\ op = "A" /\ (run # "uncertain" \/ op \in reviewed)`, {
    op: '"B"', priorRun: 'run', priorTool: 'tool', run: '"running"',
    tool: '"none"', stopped: 'FALSE', pc: '"waiting"',
  }),
};

export const invariants = {
  NoReplay: '~replay',
  OneDecision: t`approved \cap denied = {}`,
  BoundApproval: t`~wrongApproval /\ sent \subseteq approved /\ (tool \in {"started","completed","uncertain"} => op \in approved)`,
  ReceiptAfterSend: t`tool = "completed" => op \in sent`,
  ReviewBeforeNewWork: t`op = "B" /\ "A" \in unknown => "A" \in reviewed`,
  PreserveUnknown: t`(op \in unknown => run = "uncertain") /\
    (op = "B" /\ "A" \in unknown => priorRun = "uncertain") /\
    (tool = "uncertain" => run = "uncertain")`,
  DurableSend: t`(op \in sent => tool \in {"started","completed","uncertain"}) /\
    (op = "B" /\ "A" \in sent => priorTool \in {"completed","uncertain"})`,
  NoUnsettledFinish: t`tool = "started" => run = "running"`,
  OnlyHumanReview: 'reviewed = humanReviews',
  NoEarlyReview: t`reviewed \subseteq unknown`,
};

export function model(path: string[] = [], target = "FALSE") {
  const keys = Object.keys(initial) as (keyof typeof initial)[];
  const definitions = Object.entries(actions).map(([name, { guard, update }]) => {
    const unchanged = keys.filter(k => !(k in update));
    const assignments = Object.entries(update).map(([k, v]) => `${k}' = (${v})`);
    return `${name} == ` + [`(${guard})`, ...assignments, `UNCHANGED <<${unchanged}>>`].join(' /\\ ');
  });
  // A witness restricts Next to a concrete sequence of the same actions.
  // Its final state must violate exactly MissingWitness.
  const next = path.length ? path.map((name, i) => {
    const label = `Step${i}_${name}`;
    definitions.push(t`${label} == index = ${i} /\ ${name} /\ index' = ${i + 1}`);
    return label;
  }) : Object.keys(actions);
  return t`---- MODULE Mcp ----
VARIABLES ${keys}${path.length ? ", index" : ""}
Init == ${path.length ? "index = 0 /\\ " : ""}${keys.map(k => `${k} = ${initial[k]}`).join(' /\\ ')}
NoExecution == tool \in {"none","notSent"} /\ priorRun # "same"
${definitions.join('\n')}
Next == ${next.join(' \\/ ')}
${Object.entries(invariants).map(([k,v]) => `${k} == ${v}`).join('\n')}
MissingWitness == ${path.length ? `~(index = ${path.length} /\\ (${target}))` : "TRUE"}
====`;
}
