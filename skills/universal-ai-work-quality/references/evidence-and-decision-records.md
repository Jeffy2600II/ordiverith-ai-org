# Evidence and Decision Records

## Evidence record

For consequential work, capture only what is useful:

| Field | Meaning |
|---|---|
| Claim | The proposition being relied on |
| Type | Observed fact, source-backed fact, inference, assumption, estimate, or unknown |
| Source | Where it came from |
| Checked at | Date/time when freshness matters |
| Confidence | Qualitative confidence and reason |
| Limitation | Missing context or caveat |
| Verification | How the claim could be checked |

Do not assign numerical confidence unless a meaningful calibration method exists.

## Source quality

Evaluate sources by:
- authority and expertise,
- directness to the claim,
- recency where time-sensitive,
- method and transparency,
- corroboration,
- potential conflicts of interest.

Prefer primary sources for specifications, policies, research findings, and product behavior. Use secondary sources for explanation or context, not as a substitute when a primary source is available.

## Assumption register

Record assumptions that materially affect the work:

| Assumption | Why needed | Impact if wrong | How to verify |
|---|---|---|---|

Do not list trivial assumptions that do not affect decisions.

## Decision record

For material decisions, record:

- **Decision:** what was selected.
- **Context:** what problem or constraint prompted it.
- **Options:** meaningful alternatives considered.
- **Rationale:** why this option fits best.
- **Consequences:** trade-offs and expected effects.
- **Revisit trigger:** what new evidence would justify reconsideration.

A short decision record is preferable to an exhaustive narrative.

## Change record

For existing systems or artifacts, capture:
- what changed,
- why it changed,
- affected components,
- tests performed,
- known risks,
- rollback or recovery option where relevant.

## Traceability

Link requirements to outputs and checks where the task's complexity justifies it. Traceability helps identify missing implementation and unverified claims. Avoid building a heavyweight traceability matrix for a trivial task.
