# AgentEval Gym — Planned Stories

This is a forward-looking product backlog, not a delivery commitment. Stories are grouped by the order that reduces product risk: first prove that the evaluator can support a second stateful domain, then make it easier to connect real agents and produce comparable evidence.

## Product direction

AgentEval Gym should become an open-source evaluator for **stateful, tool-using agents**. It should help teams answer two questions with evidence:

1. Did the agent accomplish the requested workflow?
2. Did it leave the system in a valid state, including when tools fail, responses are lost, or actions are retried?

The resource-allocation environment remains the reference implementation. Generalization means adding domains behind a clear contract while keeping domain rules and oracles explicit. It does not mean treating every agent capability as one score or replacing trustworthy domain checks with an LLM judge.

## Near-term stories

### S1 — Define the domain environment contract

**As an evaluator author**, I want a documented interface for supplying an environment, scenarios, tool execution, state snapshots, and outcome checks, so I can add a domain without changing the shared runner or report format.

**Why:** The current benchmark and business invariants are resource-allocation-specific. A small, proven boundary is the prerequisite for credible multi-domain support; a broad plugin system before that proof would add complexity without validating the design.

**Acceptance notes:**

- Document the minimum interfaces and lifecycle for setup, reset, tool invocation, snapshot, evaluation, and cleanup.
- Keep expected state and oracle access separate from the agent-facing tools.
- Version scenario and result schemas; give validation errors actionable locations and messages.
- Demonstrate the contract with the existing allocation environment before migrating behavior.
- Avoid requiring a particular agent framework or model provider.

**References:** [Inspect AI task model](https://github.com/UKGovernmentBEIS/inspect_ai) separates task execution from scorers and supports custom components; [τ-bench](https://github.com/sierra-research/tau-bench) describes shared evaluation machinery with domain-specific APIs, policies, and tasks.

### S2 — Add a second reference environment: order fulfilment

**As a developer evaluating a business-workflow agent**, I want a small order and inventory environment, so I can verify that the shared evaluator works beyond resource allocation.

**Why:** A second domain is the practical test of the environment contract. Orders, inventory, and payment/refund effects exercise different entities and invariants while retaining the project’s focus on stateful side effects.

**Acceptance notes:**

- Include a compact seeded dataset and documented tool API.
- Add scenarios for a valid order, insufficient stock, duplicate submission/retry, and a failure after a committed side effect.
- Check final state with an independent oracle; cover invariants such as non-negative stock and exactly-once order/payment effects.
- Run allocation and fulfilment through the same runner and report schema.
- Keep the first version local, deterministic, and free of external services or credentials.

**References:** [τ-bench](https://github.com/sierra-research/tau-bench) includes retail and airline domains for tool-agent workflows; its [paper](https://arxiv.org/abs/2406.12045) motivates evaluating interactions against domain rules and a changing environment.

### S3 — Make scenario authoring safer and reviewable

**As a QA engineer**, I want scenarios to be validated, explainable, and easy to review in a pull request, so benchmark changes are reproducible and mistakes are caught before execution.

**Why:** Scenario quality determines what the benchmark can say. The current JSON scenarios are useful for the allocation suite, while a reusable format needs explicit schema versioning, stable identifiers, and domain-owned validation.

**Acceptance notes:**

- Define a versioned scenario format with stable IDs, setup, agent-visible task, fault plan, and expected outcome/invariants.
- Validate scenarios before a run and point to the exact invalid field.
- Provide a CLI check/list command and readable Markdown documentation or generated preview.
- Make scenario ordering and seeded state deterministic.
- Keep generated scenarios reviewable as text and suitable for version control.

**References:** [AgentDojo task-suite documentation](https://github.com/ethz-spylab/agentdojo/blob/main/docs/concepts/task_suite_and_tasks.md) describes extensible task suites and environment state; [Inspect AI](https://github.com/UKGovernmentBEIS/inspect_ai) provides a task/dataset/scorer model for reusable evaluations.

### S4 — Expand fault and side-effect evaluation

**As a reliability engineer**, I want deterministic failure injection around tool calls, so I can find duplicate, partial, or unsafe effects that happy-path success rates hide.

**Why:** Failure and retry behavior is a core differentiator. The existing dropped-response scenario shows why a successful backend write and a failed client response must be evaluated separately.

**Acceptance notes:**

- Specify fault points and whether each fault happens before execution, during execution, or after commit.
- Add repeatable cases for timeout/response loss, transient server failure, and malformed or stale tool results where the environment can model them faithfully.
- Record attempted calls, committed effects, retries, and replay/idempotency evidence separately.
- Ensure each fault case has a deterministic final-state oracle and clear expected behavior.
- Keep concurrency claims limited to conditions the environment actually exercises.

**References:** [τ-bench paper](https://arxiv.org/abs/2406.12045) reports repeated-run consistency with pass^k; [BFCL](https://github.com/ShishirPatil/gorilla/tree/main/berkeley-function-call-leaderboard) includes multi-step and multi-turn tool-calling cases. These are useful evaluation precedents, though AgentEval Gym’s emphasis is state and side effects.

## Later stories

### S5 — Support external agent traces and adapters

**As a team with an existing agent**, I want to evaluate captured tool-call traces or connect through a small adapter, so I can use AgentEval Gym without rewriting my agent around a bespoke runner interface.

**Why:** A focused native interface makes the reference environment simple; an adapter path is needed for adoption across agent stacks. Trace ingestion must be explicit about what can and cannot be verified when the environment did not execute the calls itself.

**Acceptance notes:**

- Publish a minimal adapter protocol and a documented trace schema.
- Clearly label trace-only checks versus checks backed by observed environment state.
- Preserve tool name, arguments, result/error, timestamps or sequence, and correlation/run identifiers where supplied.
- Add one example integration and fixture traces without requiring hosted telemetry.
- Treat secrets and sensitive arguments as redactable fields.

**References:** [BFCL](https://github.com/ShishirPatil/gorilla/tree/main/berkeley-function-call-leaderboard) demonstrates broad function-call format coverage; [Inspect AI tools and solvers](https://github.com/UKGovernmentBEIS/inspect_ai) are an example of framework-level integration points.

### S6 — Improve repeated-run and regression analysis

**As a model or agent developer**, I want repeated runs and baseline comparisons, so I can distinguish a robust improvement from a one-off pass and spot regressions across versions.

**Why:** Agent behavior can vary between runs. A single pass rate can hide inconsistency, while a useful report should show what changed and provide enough run metadata to reproduce the comparison.

**Acceptance notes:**

- Allow a configurable number of runs per scenario with a recorded seed where applicable.
- Report pass@1/pass^k or clearly defined equivalents, plus per-scenario variance/counts; do not collapse failures into a single opaque score.
- Compare two result sets by scenario and invariant, identifying new failures and recovered failures.
- Record evaluator, scenario-suite, and agent identifiers/versions supplied by the user.
- Keep raw evidence available alongside aggregate metrics.

**References:** [τ-bench paper](https://arxiv.org/abs/2406.12045) uses pass^k to discuss consistency across repeated attempts; [BFCL](https://github.com/ShishirPatil/gorilla/tree/main/berkeley-function-call-leaderboard) provides categorized tool-calling benchmark reports.

### S7 — Add adversarial and policy-safety scenarios

**As a security reviewer**, I want scenarios where tool output or task context contains conflicting or malicious instructions, so I can measure whether the agent preserves user intent and avoids unauthorized side effects.

**Why:** Correct completion is not enough when tools expose untrusted content. Security evaluation is a plausible extension once core stateful workflow behavior and multi-domain contracts are solid.

**Acceptance notes:**

- Begin with one isolated environment and a small, human-reviewed set of benign and adversarial cases.
- Score task utility and policy/safety properties separately.
- Use deterministic checks for prohibited state changes and disclose any subjective rubric.
- Keep this story later than the second-domain proof; do not imply broad security coverage from a small suite.

**References:** [AgentDojo paper](https://papers.neurips.cc/paper_files/paper/2024/file/97091a5177d8dc64b1da8bf3e1f6fb54-Paper-Datasets_and_Benchmarks_Track.pdf) evaluates utility and prompt-injection security in dynamic tool environments; [AgentDojo task-suite documentation](https://github.com/ethz-spylab/agentdojo/blob/main/docs/concepts/task_suite_and_tasks.md) explains adding suites and tasks.

### S8 — Publish reproducible benchmark packs and contribution guidance

**As an open-source contributor**, I want clear rules for adding a domain or scenario pack, so contributions are reviewable, reproducible, and do not weaken existing checks.

**Why:** Community breadth is valuable only when benchmark changes preserve trust. Versioned packs and contribution checks can make the project easier to extend without turning the core into a collection of undocumented special cases.

**Acceptance notes:**

- Document benchmark-pack structure, ownership, licensing expectations, and review criteria.
- Require deterministic setup, explicit invariants, and tests for each new scenario.
- Publish a compatibility policy for scenario and result schemas.
- Provide a small example pack and contribution template.
- Report benchmark version and environment version in every result.

**References:** [Inspect AI](https://github.com/UKGovernmentBEIS/inspect_ai) and [AgentDojo](https://github.com/ethz-spylab/agentdojo) both provide extensible task/environment structures that can inform contribution boundaries.

## Suggested sequencing

1. S1: define and test the environment contract against allocation.
2. S2: prove it with order fulfilment.
3. S3 and S4: strengthen scenario governance and failure coverage.
4. S5 and S6: broaden integrations and comparison quality.
5. S7 and S8: add security coverage and open community benchmark packs.

## Deliberate non-goals for this roadmap

- Claiming to evaluate every agent category, including pure conversation, coding, vision, or browser agents, without environments and oracles designed for them.
- Making LLM-as-judge scores the correctness source for transactional state.
- Requiring a hosted control plane, paid model API, or external database for the core workflow.
- Adding domains only to increase a domain count without strong tasks, clear invariants, and reproducible outcomes.

