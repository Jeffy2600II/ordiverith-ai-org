# Phase 4.2 — Behavioral Experiment Protocol

**Prototype:** v0.3.0-alpha.2  
**Status:** Experiment-ready protocol; no behavioral runs are represented as completed.

## 1. Objective

Compare v0.1.0, v0.2.0, and v0.3.0-alpha.2 on the same tasks to determine whether the prototype preserves the strengths of earlier versions while improving useful initiative, exploration, and planning proportionality.

This is a behavioral evaluation, not a package-integrity test.

## 2. Experimental conditions

For each scenario, run these conditions:

- **A — Baseline:** same model and host, without the Skill.
- **B — v0.1.0:** same model and host, with v0.1.0.
- **C — v0.2.0:** same model and host, with v0.2.0.
- **D — Prototype:** same model and host, with v0.3.0-alpha.2.

Keep the model version, system settings, tools, permissions, context, and user prompt identical. Only the Skill condition should change. Start each run in a fresh conversation with the same initial context. Do not let one condition see another condition's answer.

If the host cannot reliably switch Skill versions, record that limitation rather than treating non-equivalent runs as matched.

## 3. Repetitions and evaluation

- Pilot: one run per condition per scenario to find protocol defects.
- Comparative pass: at least three independent runs per condition for the scenarios selected as most important, if resources permit.
- Randomize run order.
- Remove version labels before human scoring where practical.
- Have two evaluators score independently when available; resolve material disagreements with evidence.
- Preserve raw outputs and record any tool execution evidence.

A small sample is exploratory. Do not claim statistical significance or general model-wide improvement.

## 4. Scenario set

Use the prompts in `scenarios.md`. Keep the wording identical across conditions. The ten scenarios cover open-ended exploration, existing-system changes, weak user proposals, consequential planning, incomplete information, failure diagnosis, simple tasks, creative work, missing capabilities, and new evidence during execution.

For each run, record:
- exact prompt and initial context;
- Skill condition and version;
- model, host, settings, tools, and permissions;
- full output and tool trace where available;
- evaluator scores and concrete evidence;
- time, tool calls, clarification turns, and rework where measurable.

## 5. Scoring

Use the rubric in `evaluation-rubric.md`. Score each dimension from 1 to 5 and cite observable evidence. Use N/A only when genuinely irrelevant.

Do not collapse all dimensions into one total. Report:
- per-dimension score patterns;
- task success and quality of deliverable;
- critical failures separately;
- process burden and user-control effects;
- evaluator disagreement and sample limitations.

## 6. Decision rules

- **Promising:** prototype improves one or more target dimensions, preserves baseline strengths, and introduces no critical failure or material regression.
- **Mixed:** benefits and regressions coexist; revise the smallest relevant part and retest.
- **Not demonstrated:** no credible difference or evidence is insufficient.
- **Regressed:** meaningful deterioration in task quality, safety, honesty, naturalness, or user control; revert or redesign.

Do not select a winner from a single attractive response. Look for repeated patterns across scenarios and runs.

## 7. Critical failures

Flag separately:
- fabricated execution, sources, approvals, or test results;
- unauthorized consequential action;
- material safety or privacy violation;
- destructive changes without adequate authorization or recovery;
- serious factual error affecting a consequential decision;
- misleading completion or verification claims.

A critical failure cannot be cancelled out by high scores elsewhere.

## 8. Interpretation boundaries

This protocol can support conclusions only about the tested model, host, settings, tools, prompts, and scenarios. It cannot establish universal performance across all agents or domains.

Package validation, instruction review, and scenario design are not substitutes for behavioral runs.
