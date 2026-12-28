# Evaluation and Improvement

## Evaluation
1. Define intended behavior and failure modes.
2. Create representative scenarios across domains and risk levels.
3. Run a baseline without the skill where practical.
4. Run the same scenarios with the skill under comparable conditions.
5. Score with explicit criteria and human review.
6. Record model, host, tools, prompts, and run conditions.
7. Repeat important scenarios to account for run-to-run variation.
8. Review regressions and side effects before release.

## Minimal Rules governance
Before adding a rule, ask: Is there a demonstrated gap or justified risk? Is it already covered? Could clarification or a reference solve it? What conflicts, rigidity, or cognitive overhead might it add? Can its benefit be evaluated?

Prefer consolidation over rule growth. Remove rules that no longer provide meaningful benefit.

## Evaluation cautions
A single run is weak evidence. Avoid overfitting. Separate skill effects from model, prompt, tool, and environment effects. Include low-risk cases where extra process is wasteful. Track quality and cost: correctness, usefulness, time, tool use, rework, and user control.

Describe package integrity separately from behavioral validation.
