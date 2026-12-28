# Evaluation environment contract

AgentEval Gym evaluates a stateful workflow by coordinating an agent with a domain environment. The shared runner owns the run lifecycle. Each environment owns its scenario type, agent-facing tools, state setup, oracle-only snapshots, deterministic evaluation, and state-change explanation.

The contract is intentionally small. An environment is responsible for the parts that cannot safely be generalized across domains; the runner and report viewer consume the common lifecycle and evidence.

## Lifecycle

For each scenario, the runner:

1. Opens an isolated environment session and provides the scenario, a per-run workspace path, and optional fault plan.
2. Gives the agent only the session's tool interface and the scenario's user instruction.
3. Collects the tool trace and an oracle snapshot after the agent finishes.
4. Asks the environment to evaluate the outcome against its deterministic rules.
5. Records the environment descriptor, state diff, readable state-change summary, and counts in the result.
6. Closes the session so the environment can release clients, databases, containers, or other resources.

The agent must not receive the oracle session, expected state, or evaluator verdict. A snapshot used by an oracle should be read-only and independent from the agent-facing tool interface.

## Python interfaces

The first contract is in [`agenteval/environment.py`](../agenteval/environment.py):

- `EnvironmentDescriptor` provides a stable ID, version, name, plain-language description, and capability labels.
- `EvaluationEnvironment.open_session(...)` returns an async context manager for one isolated scenario.
- `EnvironmentSession` provides agent-facing tools, snapshots, evaluation, scenario summary metadata, state diffs, readable state changes, and state counts.
- `ScenarioDefinition` describes the small set of scenario fields the runner needs. Domain-specific scenario validation stays with the environment. Allocation scenarios now declare `schema_version: 1`; legacy files without the field load as v1, and newly built scenarios include it explicitly.
- `AgentToolset` describes the common tool-call and trace surface expected by an agent.

The runner is domain-neutral at the lifecycle boundary:

```python
runner = ScenarioRunner(environment=my_environment)
result = await runner.run(
    scenario,
    my_agent,
    database_path="artifacts/run-001.db",
)
```

An environment's `open_session` receives the `scenario`, generic `workspace_path`, and optional `fault_plan`. The runner currently retains its historical `database_path` argument for callers; it passes that location through as the environment workspace. The resource-allocation implementation uses it as a SQLite file, while another environment may use it as a temporary directory or ignore it if its isolation model differs. The session supplies `tools`, `snapshot()`, `comparison_state`, `evaluate(...)`, `scenario_summary(...)`, `state_diff(...)`, `describe_state_changes(...)`, and `state_counts(...)`.

## Reference implementation

[`ResourceAllocationEnvironment`](../benchmarks/resource_allocation/environment.py) is the first implementation of the contract. It:

- Creates a fresh SQLite database and seeds scenario state.
- Starts the local API and exposes only `ResourceTools` to the agent.
- Captures snapshots through a separate oracle session.
- Applies modeled concurrent state changes immediately before the write action.
- Evaluates response behavior and allocation invariants with the existing independent oracle.
- Produces allocation-specific, human-readable state-change descriptions.

This proves the contract against the existing domain. It does not mean the package already ships a second environment or supports arbitrary plugins. Adding order fulfilment is the next proof point.

## Reports and UI

The scenario JSON format is versioned independently from evaluation reports. The report keeps schema v2 and adds an `environments` list plus per-scenario `environment`, `state_change_summary`, and generic `final_state_counts` fields. Existing readers can ignore these additive fields.

The browser report shows the environment name, version, description, and capability labels above the metrics. Trace-only uploads are labeled as trace-only and told that no environment-state oracle was attached. Scenario details show the environment's readable state-change summary and retain a collapsible structured diff for deeper review.

This keeps the UI useful when another domain is added: users can see which environment produced a verdict and what it checks, instead of seeing allocation-specific assumptions presented as universal behavior.

## Adding an environment

1. Define a validated scenario model and an `EnvironmentDescriptor` with honest capability labels.
2. Implement the `EvaluationEnvironment` and `EnvironmentSession` protocols.
3. Keep state setup and oracle access private to the environment session; expose only the tool surface to the agent.
4. Make snapshots and verdicts deterministic. Use state checks for business invariants rather than a language-model judge.
5. Provide readable state-change summaries and generic counts alongside structured state diffs.
6. Run it through the shared `ScenarioRunner` and confirm the report and UI identify the environment correctly.

The first independent implementation should be order fulfilment, with inventory and exactly-once side-effect checks. Avoid adding a plugin registry until more than one independently useful environment demonstrates that the contract is stable.
