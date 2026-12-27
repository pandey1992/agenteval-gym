import json

from agenteval.execution import FaultPlan, ScriptedAgent, ToolCall
from agenteval.reporting import build_report, write_html_report, write_json_report


def test_report_serializes_checks_trace_and_summary(agent_runner, agenteval_scenarios, tmp_path):
    scenario = next(item for item in agenteval_scenarios if item.scenario_id == "TC001")
    result = agent_runner.run(
        scenario,
        ScriptedAgent([ToolCall("assign_resource", scenario.request.model_dump(mode="json"), "report-test")]),
    )
    report = build_report([result])
    assert report["schema_version"] == 2
    assert report["summary"]["total"] == 1
    assert report["summary"]["passed"] == 1
    assert report["summary"]["failed"] == 0
    assert report["summary"]["tool_success_rate"] == 100.0
    assert report["summary"]["http_status_counts"] == {"2xx": 1, "4xx": 0, "5xx": 0}
    assert report["scenarios"][0]["title"] == scenario.title
    assert report["scenarios"][0]["category"] == "happy_path"
    assert report["scenarios"][0]["checks"]
    assert report["scenarios"][0]["tool_trace"][0]["tool_name"] == "assign_resource"
    assert len(report["scenarios"][0]["state_diff"]["allocations_added"]) == 1

    output = write_json_report([result], tmp_path / "nested" / "report.json")
    loaded = json.loads(output.read_text(encoding="utf-8"))
    assert loaded == report

    html = write_html_report([result], tmp_path / "nested" / "report.html")
    document = html.read_text(encoding="utf-8")
    assert "AgentEval Gym Report" in document
    assert "Scenarios passed" in document
    assert "Oracle invariants" in document
    assert "Safe refusals" in document
    assert "Database state changes" in document
    assert "TC001" in document
    assert 'class="good"' in document
    assert 'class="good>' not in document
    assert 'class="bad>' not in document


def test_report_marks_fault_and_replayed_badges(agent_runner, agenteval_scenarios, tmp_path):
    scenario = next(item for item in agenteval_scenarios if item.scenario_id == "TC001")
    result = agent_runner.run(
        scenario,
        ScriptedAgent(
            [ToolCall("assign_resource", scenario.request.model_dump(mode="json"), "replay-key")],
            max_retries=1,
        ),
        fault_plan=FaultPlan(mode="lose_successful_response"),
    )
    report = build_report([result])
    assert report["summary"]["faults_injected"] == 1
    assert report["summary"]["replayed_responses"] == 1

    html = write_html_report([result], tmp_path / "fault.html")
    document = html.read_text(encoding="utf-8")
    assert '<span class="badge warn">fault</span>' in document
    assert '<span class="badge info">replayed</span>' in document
