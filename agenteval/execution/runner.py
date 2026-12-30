"""Generic scenario coordination for stateful evaluation environments."""

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from agenteval.environment import EnvironmentDescriptor, EvaluationEnvironment, ScenarioDefinition
from agenteval.evaluation.oracle import EvaluationResult
from agenteval.execution.agents import Agent, AgentIdentity, AgentRunResult
from agenteval.execution.faults import FaultPlan
from agenteval.execution.tools import ToolTrace


@dataclass(frozen=True)
class ScenarioRunResult:
    scenario_id: str
    evaluation: EvaluationResult
    agent_result: AgentRunResult
    tool_trace: tuple[ToolTrace, ...]
    final_state: Any
    initial_state: Any
    scenario: ScenarioDefinition | None = None
    environment: EnvironmentDescriptor | None = None
    state_diff: dict[str, Any] | None = None
    state_change_summary: tuple[str, ...] = ()
    final_state_counts: dict[str, int] | None = None
    scenario_metadata: dict[str, Any] | None = None
    agent: AgentIdentity | None = None

    @property
    def passed(self) -> bool:
        return self.evaluation.passed


class ScenarioRunner:
    """Coordinate an agent run without depending on a domain's database or oracle."""

    def __init__(self, environment: EvaluationEnvironment | None = None):
        if environment is None:
            from benchmarks.resource_allocation.environment import ResourceAllocationEnvironment

            environment = ResourceAllocationEnvironment()
        self.environment = environment

    async def run(
        self,
        scenario: ScenarioDefinition,
        agent: Agent,
        *,
        database_path: str | Path,
        fault_plan: FaultPlan | None = None,
        agent_name: str | None = None,
        agent_version: str | None = None,
    ) -> ScenarioRunResult:
        agent_type = type(agent)
        resolved_name = agent_name.strip() if agent_name and agent_name.strip() else None
        if resolved_name is None:
            for attribute in ("display_name", "name"):
                value = getattr(agent, attribute, None)
                if isinstance(value, str) and value.strip():
                    resolved_name = value.strip()
                    break
        resolved_name = resolved_name or agent_type.__name__
        identity = AgentIdentity(
            display_name=str(resolved_name),
            implementation=f"{agent_type.__module__}.{agent_type.__qualname__}",
            version=str(agent_version) if agent_version is not None else None,
        )
        async with self.environment.open_session(
            scenario,
            workspace_path=str(database_path),
            fault_plan=fault_plan,
        ) as session:
            agent_result = await agent.run(scenario.user_instruction, session.tools)
            trace = tuple(session.tools.trace)
            after = session.snapshot()
            before = session.comparison_state
            verdict = session.evaluate(scenario, agent_result, after)
            return ScenarioRunResult(
                scenario_id=scenario.scenario_id,
                evaluation=verdict,
                agent_result=agent_result,
                tool_trace=trace,
                final_state=after,
                initial_state=before,
                scenario=scenario,
                environment=self.environment.descriptor,
                state_diff=session.state_diff(before, after),
                state_change_summary=session.describe_state_changes(before, after),
                final_state_counts=session.state_counts(after),
                scenario_metadata=session.scenario_summary(scenario),
                agent=identity,
            )

