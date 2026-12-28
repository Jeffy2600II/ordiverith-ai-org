# Quality, Verification, and Validation

## Quality is multidimensional

Select dimensions based on the task:

- **Correctness:** facts, logic, calculations, or behavior are accurate.
- **Completeness:** required elements are present.
- **Reliability:** results remain dependable across relevant conditions and repeated use.
- **Usability:** intended users can use the result effectively.
- **Accessibility:** people with relevant abilities and assistive technologies can access it.
- **Maintainability:** future changes can be made safely and economically.
- **Security and privacy:** information and operations are appropriately protected.
- **Performance:** response time, throughput, resource use, or other relevant performance criteria are met.
- **Interoperability:** the result works with required systems and formats.
- **Operational readiness:** deployment, monitoring, recovery, and support are considered.
- **Sustainability:** material environmental, social, or resource effects are considered when relevant.
- **User outcome:** the result actually helps achieve the intended objective.

Do not assume every dimension is equally important. Do not average away a critical safety, correctness, or compliance failure.

## Verification versus validation

### Verification
Question: Did we build or produce the result according to the specified requirements?

Possible methods:
- requirement-to-output review,
- unit and integration tests,
- type checking and static analysis,
- calculation checks,
- format and schema validation,
- source and citation checks.

### Validation
Question: Is this the right result for the actual need and context?

Possible methods:
- user acceptance,
- usability testing,
- field or runtime evaluation,
- comparison with intended outcomes,
- expert review,
- operational observation.

Passing verification does not prove validation.

## Test selection

Choose tests based on failure modes and risk.

- **Basic checks:** formatting, required fields, syntax, arithmetic.
- **Unit checks:** isolated behavior.
- **Integration checks:** interactions across components.
- **System checks:** end-to-end behavior.
- **Regression checks:** previously working behavior remains intact.
- **Negative tests:** invalid or unexpected inputs are handled safely.
- **Boundary tests:** limits and edge conditions.
- **Performance checks:** relevant latency, throughput, or resource use.
- **Security and privacy checks:** applicable threat and data handling requirements.
- **Acceptance tests:** user-visible criteria are satisfied.

Do not claim a test was run unless it was actually executed and its result observed.

## Independent verification

Where feasible, use a method that is not merely a restatement of the creation process:
- run a test,
- inspect a source,
- calculate independently,
- use a separate reviewer,
- validate against a schema,
- compare against an authoritative reference.

For high-impact work, consider independent human or specialist review.

## Completion evidence

A useful completion record identifies:
- criterion,
- check performed,
- result,
- evidence location or source,
- limitations.

Example:

| Criterion | Check | Result | Status |
|---|---|---|---|
| Required fields present | Schema validation | Passed | Verified |
| User workflow works | Not executed | Unknown | Not tested |
| Deployment completed | No deployment tool/result | Unknown | Not deployed |

## Reporting language

Use:
- **Completed** only for work actually performed.
- **Verified** only for checks actually performed and passed.
- **Partially completed** when some requirements remain.
- **Blocked** when access, information, approval, or capability prevents progress.
- **Not tested** when no suitable test was run.
- **Not deployed** when no successful deployment evidence exists.

## Quality gates

Before delivery, identify any critical failure that should prevent an unqualified success claim. A result may be deliverable with disclosed limitations, but it must not be represented as fully verified when critical checks are missing.
