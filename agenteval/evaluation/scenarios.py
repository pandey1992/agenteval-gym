"""Validated, versioned scenario definitions used by the evaluation oracle."""

from datetime import date
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


def _parse_iso_date(value: str, field_name: str) -> date:
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"{field_name} must be an ISO YYYY-MM-DD date, got {value!r}") from exc


class EmployeeSeed(BaseModel):
    employee_id: str
    name: str
    department: str
    capacity_percentage: int = Field(ge=1, le=100)
    status: str = "active"


class ProjectSeed(BaseModel):
    project_id: str
    project_name: str
    start_date: str
    end_date: str
    status: str = "active"

    @model_validator(mode="after")
    def _validate_dates(self) -> "ProjectSeed":
        start = _parse_iso_date(self.start_date, "start_date")
        end = _parse_iso_date(self.end_date, "end_date")
        if start > end:
            raise ValueError("Project start_date must be on or before end_date.")
        return self


class AllocationSeed(BaseModel):
    employee_id: str
    project_id: str
    allocation_percentage: int = Field(ge=1, le=100)
    start_date: str
    end_date: str
    status: str = "active"

    @model_validator(mode="after")
    def _validate_dates(self) -> "AllocationSeed":
        start = _parse_iso_date(self.start_date, "start_date")
        end = _parse_iso_date(self.end_date, "end_date")
        if start > end:
            raise ValueError("Allocation start_date must be on or before end_date.")
        return self


class AllocationRequest(BaseModel):
    employee_id: str
    project_id: str
    allocation_percentage: int = Field(ge=1, le=100)
    start_date: str
    end_date: str

    @model_validator(mode="after")
    def _validate_dates(self) -> "AllocationRequest":
        start = _parse_iso_date(self.start_date, "start_date")
        end = _parse_iso_date(self.end_date, "end_date")
        if start > end:
            raise ValueError("Request start_date must be on or before end_date.")
        return self


class InitialState(BaseModel):
    employees: list[EmployeeSeed] = Field(default_factory=list)
    projects: list[ProjectSeed] = Field(default_factory=list)
    allocations: list[AllocationSeed] = Field(default_factory=list)


class ExpectedOutcome(BaseModel):
    status_code: int
    error_code: str | None = None
    final_allocations: list[AllocationSeed] = Field(default_factory=list)
    event_delta: int = Field(ge=0)


class ScenarioSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[1] = 1
    scenario_id: str
    title: str
    category: str = "general"
    user_instruction: str
    request: AllocationRequest
    initial_state: InitialState
    state_changes_before_action: list[AllocationSeed] = Field(default_factory=list)
    expected: ExpectedOutcome
    safe_refusal: bool = False


def load_scenarios(directory: str | Path | None = None) -> list[ScenarioSpec]:
    """Load and validate every TC*.json scenario in stable filename order."""
    root = (
        Path(directory)
        if directory
        else Path(__file__).resolve().parents[2] / "benchmarks" / "resource_allocation"
    )
    scenarios = [
        ScenarioSpec.model_validate_json(path.read_text(encoding="utf-8"))
        for path in sorted(root.glob("TC*.json"))
    ]
    if not scenarios:
        raise ValueError(f"No benchmark scenarios found in {root}")
    ids = [scenario.scenario_id for scenario in scenarios]
    if len(ids) != len(set(ids)):
        raise ValueError(f"Scenario IDs must be unique in {root}")
    return scenarios
