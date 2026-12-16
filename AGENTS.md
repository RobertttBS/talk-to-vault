# AGENTS.md

<!-- BEGIN PROJECT CONTINUITY LEDGER -->
## Project Continuity Ledger

Keep the ledger at the selected workspace root, even when source is in a
nested or separate repository. `.ai/RECORD.md` holds durable project state and
concise resolved summaries; `.ai/DEBUG.md` holds active investigation state and
evidence history. Maintain these files without creating other memory files in
the project unless explicitly asked.

### Read order

Before non-trivial work, read `.ai/RECORD.md`. For debugging, read only as far
as needed in this order:

1. `.ai/RECORD.md`: `Current state` and `Handoff summary`.
2. `.ai/DEBUG.md`: `Current snapshot` for the relevant investigation.
3. Its `Corrections and superseded claims`.
4. Only the experiments relevant to the current next test.

Inherited text is context, not fresh proof. Treat unconfirmed, inferred,
provisional, or stale statements as hypotheses until revalidated.

### Debug convergence

- Separate `Reported` wording from what evidence has `Verified`. If they
  differ, update the current snapshot and use the verified problem as the
  acceptance target.
- Cross-check relevant actual-state artifacts against logs and expected
  program behavior. Inspect content, distribution, boundaries, and relationships
  to find the earliest demonstrated inconsistency, including evidence against
  the current hypothesis. Cite source locators and capture/version; distinguish
  inherited conclusions from evidence checked in this investigation.
- Establish capture/version scope and artifact lifetime or reuse where relevant.
  Limit uncertain evidence to supported claims; do not treat an uncertain
  region as proof or as grounds to discard all available state.
- Treat an open question about runtime state as a read to attempt, not a
  terminal label. Before writing "unknown", "not proven", or "correlation
  only", try to answer it from existing artifacts (dump, log, build outputs)
  and record the result, including negative results.
- Missing artifact identity (no ELF/map beside a dump, unlabeled build) is a
  task: compare the artifact with candidate local builds and record the match.
  If no build matches, raw-address reads remain usable; narrow the claims
  instead of skipping the artifact.
- Follow the victim: for a lost, stale, or wrong value, locate the affected
  item (LBA, unit, address, record) in every state store that should hold it
  along its write, staging, persistence, rebuild/load, and lookup path, and
  find the earliest store where it diverges.
- When one instance of a structure is anomalous, census its peers (all banks,
  slots, entries) for size, boundary, and which instances are affected; the
  pattern usually points to the code path.
- Use an available state-query tool for dumps (for firmware DumpMem, the
  `dumpfa-interpreter` skill and its `references/DEBUG_WORKFLOW.md`) instead
  of ad hoc parsing.
- Complete these existing-artifact checks before relying on source audit
  alone, cross-project comparison, new instrumentation, or reruns.
  State what observation is still missing, why it cannot be recovered, and how
  the next test distinguishes explanations. Bound inspection by the failure: a
  peer census of the anomalous structure is expected; blind scans of unrelated
  state are not. Lack of an obvious source bug alone does not justify
  switching projects.
- A known-good version, branch, or configuration of the same project is not
  subject to that ordering: diff it against the failing one alongside the
  artifact checks, list every difference on the failing path, and eliminate
  each one with a stated reason. Test each hypothesis against a passing case
  before reporting it.
- Give important observations stable IDs. Each active hypothesis must state
  which observations it explains, its gaps or required assumptions, a kill
  check, and the cheapest decisive next test.
- Widen before narrowing: list at least six candidates across layers (data
  layout, lifecycle/reset, persistence/flush, concurrency/ordering, build or
  configuration identity, capture artifact), and pattern-hunt the raw artifact
  without a hypothesis (strides, repeated values, fill patterns, boundaries,
  entries that differ from peers). Repeat when all active hypotheses die.
- After that pass, treat three active primary hypotheses as a strong default
  limit. Mark other candidates weakened, rejected, or superseded unless
  complexity justifies keeping more.
- Do not treat different builds, versions, products, datasets, or environments
  as controlled A/B evidence until the single-capture flow and configuration
  or source identity are established.

### Root-cause and fix gates

- Keep root cause `Open` when no model explains all key observations.
- Use `Provisional hypothesis` when one model covers the observations but
  still depends on unobserved runtime assumptions.
- Use `Confirmed` only when the decisive transition was directly observed or
  reproduced and plausible alternatives were killed.
- Call a change a root-cause fix only when it repairs the demonstrated
  violated invariant. Otherwise label it diagnostic instrumentation,
  reproduction aid, defensive mitigation, or speculative candidate.
- Record the violated invariant, restoration mechanism, expected observation
  changes, acceptance test, and validation actually run before promoting a
  fix to verified.

### Ledger ownership and closeout

Update the current snapshot in place; preserve experiments and corrections as
chronological evidence history. Supersede stale claims explicitly. Keep detailed
active reasoning in DEBUG rather than duplicating it in RECORD.

Before handoff, perform a contradiction review: check snapshot currency, clearly
superseded leading claims, root-cause/fix evidence, ledger agreement, and one
prioritized next decisive test. Report new evidence or eliminated hypotheses,
or the precise missing observation blocking progress; ledger or diagram updates
alone do not establish investigation progress. Root cause may remain open.
In the chat reply, lead with the plain-language judgment (what the problem is,
whether it is a product bug, what to do next) and a confidence word. Keep
observation IDs, evidence levels, and kill checks in DEBUG and link to them.
When resolved, retain the trace in DEBUG and put only a concise
root-cause/fix/verification summary in RECORD. If the global instructions
configure central agent memory and the resolution holds a Confirmed conclusion
reusable outside this project, propose one candidate line (what, scope, when
relevant) to the user. Write central memory only after the user approves.
<!-- END PROJECT CONTINUITY LEDGER -->
