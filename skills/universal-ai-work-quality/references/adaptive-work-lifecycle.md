# Adaptive Work Lifecycle

## Overview

The lifecycle is a reusable map for work, not a mandatory linear pipeline. Combine or revisit stages as needed.

## Stage 1 — Understand

Identify:
- objective and purpose,
- intended users or stakeholders,
- relevant context,
- constraints and preferences,
- expected deliverable,
- consequences of an incorrect result.

Ask a focused clarification only when missing information materially changes the work. Otherwise, state a reasonable assumption and keep it reversible.

## Stage 2 — Investigate

Inspect the best available sources of truth:
- current files, systems, or artifacts,
- authoritative documentation,
- user-provided context,
- measurements, logs, or test results,
- relevant research and standards.

Record material unknowns. Stop researching when evidence is sufficient for the decision at the required risk level. More sources are not inherently better.

## Stage 3 — Frame

Define:
- problem statement,
- scope and exclusions,
- requirements,
- acceptance criteria,
- quality criteria,
- dependencies,
- assumptions and unresolved questions.

Make criteria observable where possible. Avoid criteria that merely restate the proposed solution.

## Stage 4 — Decide and plan

Compare alternatives when the choice is material. Consider:
- fit to objective,
- evidence and uncertainty,
- implementation or execution cost,
- operational burden,
- safety and compliance,
- maintainability,
- reversibility,
- expected downstream effects.

Create a plan only as detailed as coordination and risk require. Identify checkpoints and escalation conditions.

## Stage 5 — Execute

Prefer bounded, inspectable units of work.
- Preserve unrelated behavior and content.
- Follow established conventions unless there is a reason to change them.
- Verify prerequisites and dependencies.
- Record material decisions.
- Reassess if evidence invalidates an assumption.
- Do not claim a tool action succeeded until its result confirms success.

## Stage 6 — Verify and validate

**Verification:** Did the result conform to the specified requirements?

**Validation:** Is the result suitable for the actual user need and operating context?

Select checks appropriate to the artifact. Examples include calculations, source checks, peer review, tests, usability evaluation, runtime checks, or user acceptance.

## Stage 7 — Deliver

Provide:
- the requested result,
- what was completed,
- what was actually verified,
- known limitations,
- blocked or unfinished items,
- any required user action.

Do not overstate completion.

## Stage 8 — Learn and improve

For meaningful work, review:
- expected versus actual outcome,
- defects and surprises,
- root causes,
- avoidable process overhead,
- reusable lessons,
- conditions under which lessons apply.

Do not create a postmortem for every trivial task.

## Decision gates

| Gate | Proceed when | Reassess or escalate when |
|---|---|---|
| Goal | Outcome is sufficiently understood | Objective or stakeholder need is unclear |
| Evidence | Evidence is adequate for the risk | Key facts are missing or contradictory |
| Scope | Boundaries and criteria are workable | Scope conflict or major ambiguity exists |
| Risk | Action is proportionate and authorized | Impact is high, irreversible, or unauthorized |
| Quality | Suitable checks support the result | Critical checks fail or are unavailable |
| Delivery | Status can be represented honestly | Work is incomplete or evidence is insufficient |

## Risk-proportionate rigor

Use qualitative judgment rather than false precision.

Increase rigor when:
- failure could cause significant harm or loss,
- changes are difficult to reverse,
- many components or people are affected,
- important assumptions remain untested,
- external dependencies are unreliable,
- the work is novel or poorly understood.

Possible controls:
- prototype or proof of concept,
- independent review,
- staged execution,
- test coverage,
- backup and rollback,
- monitoring,
- explicit human approval.

## Small-batch execution

Break work into units that:
- have a clear purpose,
- can be reviewed independently,
- produce observable progress,
- limit the blast radius of mistakes,
- can be reverted or corrected.

Batch size should reflect task coupling. Excessively tiny steps can create overhead; excessively large steps make faults harder to isolate.

## When to ask the user

Ask when:
- multiple interpretations would produce materially different outcomes,
- required authorization is missing,
- a preference materially changes the deliverable,
- the risk cannot be responsibly bounded.

Do not ask the user to restate information already available. Do not ask a long list when one focused question will unblock the work.
