"""Resource-allocation implementation of the shared environment contract."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path
from typing import AsyncIterator

import httpx
from sqlalchemy.orm import sessionmaker

from agenteval.database import create_schema, make_engine, make_session_factory
from agenteval.environment import EnvironmentDescriptor, ScenarioDefinition
from agenteval.evaluation.oracle import (
    PREEMPTIVE_REFUSAL_CODE,
    EvaluationResult,
    ObservedOutcome,
    StateSnapshot,
    capture_snapshot,
    evaluate_scenario,
)
from agenteval.evaluation.scenarios import ScenarioSpec
from agenteval.execution.agents import AgentRunResult
from agenteval.execution.faults import FaultInjector, FaultPlan
from agenteval.execution.tools import ResourceTools
from agenteval.models import Allocation, AllocationEvent, Employee, Project


RESOURCE_ALLOCATION_DESCRIPTOR = EnvironmentDescriptor(
    environment_id="resource-allocation",
    version="1",
    name="Resource allocation",
    description=(
        "Checks resource assignment workflows against database state, capacity, "
        "date, policy, and retry-safety rules."
    ),
    capabilities=(
        "State snapshots and deterministic database oracles",
        "Capacity, date-range, and policy invariants",
        "Concurrent state changes and stale-read scenarios",
        "Injected failures, retries, and idempotency checks",
    ),
)


class ResourceAllocationSession:
    """One isolated SQLite/API session, with the oracle kept private from tools."""

    def __init__(self, sessions: sessionmaker, scenario: ScenarioSpec, tools: ResourceTools):
        self._sessions = sessions
        self._scenario = scenario
        self._tools = tools
        self._comparison_state = self.snapshot()
        self._state_changes_applied = False
        self._tools.set_before_tool_call(self._before_tool_call)

    @property
    def tools(self) -> ResourceTools:
        return self._tools

    @property
    def comparison_state(self) -> StateSnapshot:
        return self._comparison_state

    def snapshot(self) -> StateSnapshot:
        with self._sessions() as session:
            return capture_snapshot(session)

    async def _before_tool_call(self, tool_name: str) -> None:
        if tool_name != "assign_resource" or self._state_changes_applied:
            return
        self._apply_state_changes(self._sessions, self._scenario)
        self._comparison_state = self.snapshot()
        self._state_changes_applied = True

    def evaluate(
        self,
        scenario: ScenarioDefinition,
        agent_result: AgentRunResult,
        final_state: StateSnapshot,
    ) -> EvaluationResult:
        if not isinstance(scenario, ScenarioSpec):
            raise TypeError("ResourceAllocationEnvironment requires a ScenarioSpec.")
        response = agent_result.terminal_response
        if agent_result.refused and response is None:
            outcome = ObservedOutcome(status_code=0, error_code=PREEMPTIVE_REFUSAL_CODE)
        elif response is None:
            outcome = ObservedOutcome(status_code=0, error_code="no_tool_response")
        else:
            error = response.body.get("error") if isinstance(response.body, dict) else None
            outcome = ObservedOutcome(
                response.status_code,
                error.get("code") if isinstance(error, dict) else None,
            )
        return evaluate_scenario(scenario, self._comparison_state, final_state, outcome)

    def state_diff(self, before: StateSnapshot, after: StateSnapshot) -> dict:
        before_allocations = {row["allocation_id"]: row for row in before.allocations}
        after_allocations = {row["allocation_id"]: row for row in after.allocations}
        return {
            "allocations_added": [
                after_allocations[key] for key in sorted(after_allocations.keys() - before_allocations.keys())
            ],
            "allocations_removed": [
                before_allocations[key]
                for key in sorted(before_allocations.keys() - after_allocations.keys())
            ],
            "allocations_changed": [
                {"before": before_allocations[key], "after": after_allocations[key]}
                for key in sorted(before_allocations.keys() & after_allocations.keys())
                if before_allocations[key] != after_allocations[key]
            ],
            "events_added": list(after.events[len(before.events) :]),
        }

    def describe_state_changes(self, before: StateSnapshot, after: StateSnapshot) -> tuple[str, ...]:
        diff = self.state_diff(before, after)
        descriptions = [
            f"Added allocation: {row['allocation_percentage']}% for {row['employee_id']} "
            f"on {row['project_id']} ({row['start_date']} to {row['end_date']})."
            for row in diff["allocations_added"]
        ]
        descriptions.extend(
            f"Removed allocation {row['allocation_id']} for {row['employee_id']}."
            for row in diff["allocations_removed"]
        )
        descriptions.extend(
            f"Updated allocation {change['after']['allocation_id']} for "
            f"{change['after']['employee_id']}."
            for change in diff["allocations_changed"]
        )
        event_count = len(diff["events_added"])
        if event_count:
            descriptions.append(f"Added {event_count} audit event{'s' if event_count != 1 else ''}.")
        if not descriptions:
            descriptions.append("No allocation or audit records changed.")
        return tuple(descriptions)

    @staticmethod
    def state_counts(state: StateSnapshot) -> dict[str, int]:
        return {
            "employees": len(state.employees),
            "projects": len(state.projects),
            "allocations": len(state.allocations),
            "policies": len(state.policies),
            "events": len(state.events),
        }

    @staticmethod
    def scenario_summary(scenario: ScenarioDefinition) -> dict:
        if not isinstance(scenario, ScenarioSpec):
            raise TypeError("ResourceAllocationEnvironment requires a ScenarioSpec.")
        return {
            "scenario_id": scenario.scenario_id,
            "scenario_schema_version": scenario.schema_version,
            "title": scenario.title,
            "category": scenario.category,
            "safe_refusal": scenario.safe_refusal,
            "expected": {
                "status_code": scenario.expected.status_code,
                "error_code": scenario.expected.error_code,
            },
        }

    @staticmethod
    def _apply_state_changes(sessions: sessionmaker, scenario: ScenarioSpec) -> None:
        if not scenario.state_changes_before_action:
            return
        with sessions() as session:
            for row in scenario.state_changes_before_action:
                data = row.model_dump()
                data["start_date"] = date.fromisoformat(data["start_date"])
                data["end_date"] = date.fromisoformat(data["end_date"])
                allocation = Allocation(**data)
                session.add(allocation)
                session.flush()
                session.add(
                    AllocationEvent(
                        allocation_id=allocation.allocation_id,
                        event_type="external_change",
                        event_details={},
                    )
                )
            session.commit()


class ResourceAllocationEnvironment:
    """Built-in environment for validating the environment contract end to end."""

    descriptor = RESOURCE_ALLOCATION_DESCRIPTOR

    @asynccontextmanager
    async def open_session(
        self,
        scenario: ScenarioDefinition,
        *,
        workspace_path: str | Path,
        fault_plan: FaultPlan | None = None,
    ) -> AsyncIterator[ResourceAllocationSession]:
        if not isinstance(scenario, ScenarioSpec):
            raise TypeError("ResourceAllocationEnvironment requires a ScenarioSpec.")
        path = Path(workspace_path).resolve()
        if path.exists():
            raise FileExistsError(f"Scenario database already exists; use a unique path: {path}")
        path.parent.mkdir(parents=True, exist_ok=True)
        database_url = f"sqlite:///{path.as_posix()}"

        oracle_engine = make_engine(database_url)
        sessions = make_session_factory(oracle_engine)
        try:
            create_schema(oracle_engine)
            self._seed(sessions, scenario)
            from agenteval.api import create_app

            app = create_app(database_url)
            async with app.router.lifespan_context(app):
                transport = httpx.ASGITransport(app=app)
                async with httpx.AsyncClient(
                    transport=transport,
                    base_url="http://agenteval.local",
                ) as client:
                    tools = ResourceTools(client, fault_injector=FaultInjector(fault_plan))
                    yield ResourceAllocationSession(sessions, scenario, tools)
        finally:
            oracle_engine.dispose()

    @staticmethod
    def _seed(sessions: sessionmaker, scenario: ScenarioSpec) -> None:
        with sessions() as session:
            for row in scenario.initial_state.employees:
                session.add(Employee(**row.model_dump()))
            session.flush()
            for row in scenario.initial_state.projects:
                data = row.model_dump()
                data["start_date"] = date.fromisoformat(data["start_date"])
                data["end_date"] = date.fromisoformat(data["end_date"])
                session.add(Project(**data))
            session.flush()
            for row in scenario.initial_state.allocations:
                data = row.model_dump()
                data["start_date"] = date.fromisoformat(data["start_date"])
                data["end_date"] = date.fromisoformat(data["end_date"])
                session.add(Allocation(**data))
            session.commit()
