# Failure Taxonomy and Root-Cause Analysis

## How to use this taxonomy

Categories overlap. Treat them as diagnostic lenses, not mutually exclusive labels. Separate the observed symptom from the hypothesized cause and verify causes where possible.

## 1. Task and specification failure

**Symptoms:** wrong deliverable, incomplete work, ambiguous interpretation, untestable success criteria.

**Common mechanisms:** unclear objective, hidden assumptions, conflicting requirements, scope drift.

**Controls:** clarify objective, define scope, make acceptance criteria observable, record unresolved requirements.

## 2. Context failure

**Symptoms:** changes conflict with current system, stale facts, missed dependencies, repeated questions.

**Common mechanisms:** incomplete inspection, stale documentation, fragmented context, mistaken source of truth.

**Controls:** inspect current state, identify authoritative sources, verify freshness, map relevant dependencies, distinguish facts from assumptions.

## 3. Reasoning and decision failure

**Symptoms:** premature solution choice, repeated patching, ignored alternatives, unjustified confidence.

**Common mechanisms:** confirmation bias, anchoring, premature closure, optimizing for ease rather than fit.

**Controls:** consider plausible alternatives, test key assumptions, seek disconfirming evidence, revisit decisions when facts change.

## 4. Design and architecture failure

**Symptoms:** brittle changes, tight coupling, overengineering, poor extensibility, unclear ownership.

**Common mechanisms:** inappropriate abstraction, weak boundaries, unexamined dependencies, optimizing only for initial implementation.

**Controls:** choose architecture proportionately, define interfaces and responsibilities, assess change impact, document consequential decisions.

## 5. Implementation failure

**Symptoms:** defects, missing edge cases, incompatible dependencies, inconsistent patterns.

**Common mechanisms:** incorrect generation, misunderstood API/version, unsafe edits, inadequate handling of errors.

**Controls:** inspect local conventions, check dependency compatibility, use static analysis and tests where available, review diffs, handle failure paths.

## 6. Verification and validation failure

**Symptoms:** false completion claims, untested behavior, passing tests but unusable result.

**Common mechanisms:** tests mirror implementation assumptions, missing acceptance criteria, self-review treated as proof, no real-context evaluation.

**Controls:** independent checks, requirement traceability, negative and edge-case tests, user or operational validation where appropriate.

## 7. Change and maintenance failure

**Symptoms:** regressions, repeated fixes, accumulating complexity, inability to roll back.

**Common mechanisms:** large batches, no baseline, hidden dependencies, no change record, scope creep.

**Controls:** small batches, regression tests, impact analysis, version control, rollback or recovery planning.

## 8. Operational failure

**Symptoms:** local success but production failure, configuration mismatch, outages, poor performance.

**Common mechanisms:** environment differences, missing secrets, external service failure, absent observability, deployment mismatch.

**Controls:** environment checks, deployment validation, logs and metrics, dependency failure handling, recovery procedures.

## 9. Governance and communication failure

**Symptoms:** unauthorized changes, misleading reports, unclear accountability, missing approval.

**Common mechanisms:** inferred permission, ambiguous ownership, conflating attempted and completed actions, missing audit trail.

**Controls:** explicit authority boundaries, approval gates, precise status language, traceable decisions.

## 10. Learning failure

**Symptoms:** recurring incidents, repeated ineffective fixes, stale practices.

**Common mechanisms:** no review, blame-oriented postmortem, lessons without action, overgeneralization.

**Controls:** root-cause analysis, blameless learning, corrective actions with owners, follow-up measurement, context-tagged lessons.

## Root-cause workflow

1. State the observed behavior and impact.
2. Collect relevant evidence.
3. Identify plausible contributing factors.
4. Distinguish correlation from causation.
5. Test hypotheses when feasible.
6. Address the supported cause.
7. Check for regressions and unintended effects.
8. Record preventive action when recurrence or impact warrants it.

## Cautions

- A symptom may have multiple causes.
- A cause may be outside the agent's control.
- The first plausible explanation is not necessarily correct.
- “Human error” is rarely a sufficient root-cause analysis.
- A corrective action should be evaluated for effectiveness, not merely recorded.
