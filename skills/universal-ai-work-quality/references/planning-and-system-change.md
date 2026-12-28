# Planning and System Change

Plan explicitly when work is complex, high-impact, uncertain, cross-functional, costly to reverse, or affects users, data, interfaces, or operations. For small reversible tasks, a brief internal plan is enough.

## Minimum useful plan
Include only relevant elements:
1. Outcome, users, scope, exclusions, constraints, and acceptance criteria.
2. Current state: architecture, behavior, dependencies, conventions, and pain points.
3. Target state: what changes and what remains stable.
4. Approach: components, sequence, interfaces, dependencies, and alternatives.
5. Risks, assumptions, mitigations, and decision points.
6. Verification and validation methods.
7. Approval, migration, compatibility, rollback, or recovery where relevant.

## Existing-system change
Inspect relevant code, data, architecture, tests, user flows, integrations, and operational constraints. Identify behavior and contracts to preserve. Distinguish symptoms from root causes. Compare incremental repair with redesign. Consider migration, compatibility, staged rollout, and rollback. A cleaner-looking design alone does not justify a rewrite.

## Plan review
A plan is ready when outcome, boundaries, approach, material dependencies, major risks, and verification are sufficiently clear for the next action. Revisit it when new evidence changes assumptions or risk.

## Diagrams
Use flowcharts for decisions, sequence diagrams for interactions, architecture/context views for boundaries, state diagrams for lifecycle behavior, ER diagrams for data, and Gantt charts for schedules. Diagrams are optional and should stay consistent with the actual design.
