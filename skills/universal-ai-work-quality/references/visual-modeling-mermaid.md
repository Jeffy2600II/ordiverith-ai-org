# Visual Modeling with Mermaid

Use diagrams to clarify structure, flow, dependencies, state, or sequence—not as decoration.

| Need | Diagram |
|---|---|
| Process and decisions | `flowchart` |
| Interactions over time | `sequenceDiagram` |
| Data relationships | `erDiagram` |
| Lifecycle transitions | `stateDiagram-v2` |
| Schedule and dependencies | `gantt` |
| Concept hierarchy | `mindmap` |

Use meaningful labels, show relevant boundaries and direction, avoid unnecessary detail, and keep diagrams consistent with written plans and actual artifacts. Validate syntax when possible. Update or remove stale diagrams.

Example:
```mermaid
flowchart TD
  A[Frame outcome] --> B[Assess risk and complexity]
  B --> C{Important uncertainty?}
  C -- Yes --> D[Research]
  C -- No --> E[Plan proportionately]
  D --> E
  E --> F[Execute with appropriate safeguards]
  F --> G[Verify and validate]
  G --> H[Deliver with evidence and limitations]
```
