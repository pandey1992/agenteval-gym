"""Small contracts for evaluating agents inside stateful domain environments.

An environment owns its scenario schema, agent-facing tools, isolated state,
and deterministic oracle. The runner only coordinates the agent and records
the evidence returned by the environment.
"""

from __future__ import annotations

from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Protocol

from agenteval.evaluation.oracle import EvaluationResult

if TYPE_CHECKING:
    from agenteval.execution.faults import FaultPlan
    from agenteval.execution.tools import AgentToolset


@dataclass(frozen=True)
class EnvironmentDescriptor:
    """User-facing identity and coverage summary for one evaluator environment."""

    environment_id: str
    version: str
    name: str
    description: str
    capabilities: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.environment_id,
            "version": self.version,
            "name": self.name,
            "description": self.description,
            "capabilities": list(self.capabilities),
        }


class ScenarioDefinition(Protocol):
    """Minimum scenario fields the shared runner needs to start an agent."""

    scenario_id: str
    title: str
    category: str
    user_instruction: str


class EnvironmentSession(Protocol):
    """One isolated scenario lifecycle, hidden state included only for the oracle."""

    @property
    def tools(self) -> "AgentToolset": ...

    @property
    def comparison_state(self) -> Any:
        """State baseline used by the oracle (may be refreshed before a write)."""
        ...

    def snapshot(self) -> Any:
        """Capture state through an oracle-only, read-only path."""
        ...

    def evaluate(
        self,
        scenario: ScenarioDefinition,
        agent_result: Any,
        final_state: Any,
    ) -> EvaluationResult: ...

    def describe_state_changes(self, before: Any, after: Any) -> tuple[str, ...]: ...

    def state_diff(self, before: Any, after: Any) -> dict[str, Any]: ...

    def state_counts(self, state: Any) -> dict[str, int]: ...

    def scenario_summary(self, scenario: ScenarioDefinition) -> dict[str, Any]: ...


class EvaluationEnvironment(Protocol):
    """Contract implemented by a domain-specific, isolated evaluation environment."""

    descriptor: EnvironmentDescriptor

    def open_session(
        self,
        scenario: ScenarioDefinition,
        *,
        workspace_path: str,
        fault_plan: FaultPlan | None = None,
    ) -> AbstractAsyncContextManager[EnvironmentSession]: ...
