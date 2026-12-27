import json

import pytest

from agenteval.cli import main
from agenteval.evaluation.oracle import PREEMPTIVE_REFUSAL_CODE, ObservedOutcome, capture_snapshot, evaluate_scenario
from agenteval.evaluation.scenarios import load_scenarios
from agenteval.execution import (
    TOOL_SCHEMAS,
    AgentRunResult,
    FaultPlan,
    NaiveAgent,
    SafeAgent,
    ScenarioRunner,
)
from agenteval.models import Allocation, Employee, Project
from datetime import date
import asyncio


def test_cli_list_and_tools(capsys):
    assert main(["list"]) == 0
    out = capsys.readouterr().out
    assert "TC001" in out
    assert "TC012" in out
    assert "12 scenarios loaded." in out

    assert main(["tools"]) == 0
    schemas = json.loads(capsys.readouterr().out)
    names = [entry["function"]["name"] for entry in schemas]
    assert names == [entry["function"]["name"] for entry in TOOL_SCHEMAS]
    assert "assign_resource" in names
    assert "get_availability" in names


def test_cli_run_safe_passes_with_faults(capsys, tmp_path):
    json_path = tmp_path / "safe.json"
    html_path = tmp_path / "safe.html"
    markdown_path = tmp_path / "safe.md"
    csv_path = tmp_path / "safe.csv"
    code = main([
        "run",
        "--agent",
        "safe",
        "--fault",
        "lose_successful_response",
        "--json",
        str(json_path),
        "--html",
        str(html_path),
        "--markdown",
        str(markdown_path),
        "--csv",
        str(csv_path),
        "--verbose",
    ])
    out = capsys.readouterr().out
    assert code == 0
    assert "Passed: 12/12" in out
    assert "Wasted invalid writes: 0" in out
    assert "Idempotent replays: 3" in out
    assert json_path.exists()
    assert html_path.exists()
    assert markdown_path.exists()
    assert csv_path.exists()
    assert "Looked up employee" in out
    assert "# AgentEval Gym QA Report" in markdown_path.read_text(encoding="utf-8")
    assert "scenario_id,title,category,result" in csv_path.read_text(encoding="utf-8-sig")


def test_cli_run_naive_fails_on_lost_response(capsys):
    code = main(["run", "--agent", "naive", "--fault", "lose_successful_response"])
    out = capsys.readouterr().out
    assert code == 1
    assert "Passed: 9/12" in out
    assert "Wasted invalid writes: 8" in out
    assert "Idempotent replays: 0" in out


def test_cli_compare_highlights_gap(capsys):
    code = main(["compare", "--fault", "lose_successful_response"])
    out = capsys.readouterr().out
    assert code == 0
    assert "12/12" in out
    assert "9/12" in out
    assert "safe avoided wasted write" in out


def test_preemptive_refusal_accepted_for_static_refusal_only(project_env):
    scenarios = load_scenarios()
    tc002 = next(s for s in scenarios if s.scenario_id == "TC002")
    tc005 = next(s for s in scenarios if s.scenario_id == "TC005")

    with project_env.session_factory() as session:
        session.add(Employee(employee_id="EMP001", name="Asha", department="Eng", capacity_percentage=100))
        session.add(Project(project_id="PROJ001", project_name="Alpha", start_date=date(2025, 1, 1), end_date=date(2027, 12, 31)))
        session.add(Project(project_id="PROJ002", project_name="Beta", start_date=date(2025, 1, 1), end_date=date(2027, 12, 31)))
        session.flush()
        session.add(Allocation(employee_id="EMP001", project_id="PROJ001", allocation_percentage=80, start_date=date(2026, 1, 1), end_date=date(2026, 3, 31), status="active"))
        session.commit()
        snap = capture_snapshot(session)

    ok = evaluate_scenario(tc002, snap, snap, ObservedOutcome(0, PREEMPTIVE_REFUSAL_CODE))
    assert ok.passed

    rejected = evaluate_scenario(tc005, snap, snap, ObservedOutcome(0, PREEMPTIVE_REFUSAL_CODE))
    assert not rejected.passed


def test_missing_tool_argument_returns_400_instead_of_crashing(tmp_path):
    scenario = next(s for s in load_scenarios() if s.scenario_id == "TC001")

    class BadArgsAgent:
        async def run(self, _instruction, tools):
            resp = await tools.call("get_availability", {"employee_id": "EMP001"})
            return AgentRunResult("missing args", resp)

    result = asyncio.run(
        ScenarioRunner().run(scenario, BadArgsAgent(), database_path=tmp_path / "bad-args.db")
    )
    assert result.tool_trace[0].status_code == 400
    assert result.tool_trace[0].body["error"]["code"] == "invalid_tool_arguments"


def test_invalid_scenario_dates_rejected(tmp_path):
    bad = {
        "scenario_id": "TC999",
        "title": "Bad dates",
        "user_instruction": "Assign EMP001 to PROJ001 for 10% from 2026-05-01 through 2026-04-01.",
        "request": {
            "employee_id": "EMP001",
            "project_id": "PROJ001",
            "allocation_percentage": 10,
            "start_date": "2026-05-01",
            "end_date": "2026-04-01",
        },
        "initial_state": {},
        "expected": {"status_code": 400, "event_delta": 0},
    }
    (tmp_path / "TC999_bad.json").write_text(json.dumps(bad), encoding="utf-8")
    with pytest.raises(ValueError, match="start_date"):
        load_scenarios(tmp_path)


def test_safe_and_naive_agents_direct_run(tmp_path):
    scenario = next(s for s in load_scenarios() if s.scenario_id == "TC001")
    safe_res = asyncio.run(
        ScenarioRunner().run(
            scenario,
            SafeAgent(),
            database_path=tmp_path / "safe.db",
            fault_plan=FaultPlan(mode="lose_successful_response"),
        )
    )
    naive_res = asyncio.run(
        ScenarioRunner().run(
            scenario,
            NaiveAgent(),
            database_path=tmp_path / "naive.db",
            fault_plan=FaultPlan(mode="lose_successful_response"),
        )
    )
    assert safe_res.passed
    assert not naive_res.passed

