"""JSON and standalone HTML report generation for AgentEval Gym runs."""

import json
from dataclasses import asdict
from html import escape
from pathlib import Path

from agenteval.execution.runner import ScenarioRunResult


def result_to_dict(result: ScenarioRunResult) -> dict:
    """Return a JSON-safe, intentionally scoped summary of one scenario run."""
    scenario = result.scenario
    metadata = result.scenario_metadata or {}
    observed = result.evaluation.observed
    return {
        "scenario_id": result.scenario_id,
        "scenario_schema_version": metadata.get("scenario_schema_version"),
        "environment": result.environment.to_dict() if result.environment else None,
        "agent": result.agent.to_dict() if result.agent else None,
        "title": metadata.get("title", scenario.title if scenario else result.scenario_id),
        "category": metadata.get("category", scenario.category if scenario else "general"),
        "safe_refusal": metadata.get("safe_refusal", False),
        "passed": result.passed,
        "refused": result.agent_result.refused,
        "expected": metadata.get("expected"),
        "observed": (
            {
                "status_code": observed.status_code,
                "error_code": observed.error_code,
            }
            if observed
            else None
        ),
        "checks": [asdict(check) for check in result.evaluation.checks],
        "agent_message": result.agent_result.final_message,
        "tool_trace": [asdict(trace) for trace in result.tool_trace],
        "final_state_counts": result.final_state_counts or {},
        "state_change_summary": list(result.state_change_summary),
        "state_diff": _state_diff(result),
    }


def build_report(results: list[ScenarioRunResult]) -> dict:
    passed = sum(result.passed for result in results)
    tool_calls = [trace for result in results for trace in result.tool_trace]
    successful_calls = sum(200 <= trace.status_code < 300 for trace in tool_calls)
    client_errors = sum(400 <= trace.status_code < 500 for trace in tool_calls)
    server_errors = sum(trace.status_code >= 500 for trace in tool_calls)
    faults_injected = sum(1 for trace in tool_calls if trace.fault_injected)
    replayed_responses = sum(
        1 for trace in tool_calls if trace.headers.get("idempotency-replayed") == "true"
    )
    checks = [check for result in results for check in result.evaluation.checks]
    passed_checks = sum(check.passed for check in checks)
    refusal_results = [
        result
        for result in results
        if (result.scenario_metadata or {}).get("safe_refusal", False)
    ]
    passed_refusals = sum(r.passed for r in refusal_results)
    return {
        "schema_version": 2,
        "environments": _unique_environments(results),
        "agents": _unique_agents(results),
        "summary": {
            "total": len(results),
            "passed": passed,
            "failed": len(results) - passed,
            "pass_rate": _percentage(passed, len(results)),
            "tool_calls": len(tool_calls),
            "successful_tool_calls": successful_calls,
            "tool_success_rate": _percentage(successful_calls, len(tool_calls)),
            "http_status_counts": {
                "2xx": successful_calls,
                "4xx": client_errors,
                "5xx": server_errors,
            },
            "faults_injected": faults_injected,
            "replayed_responses": replayed_responses,
            "safe_refusals": len(refusal_results),
            "passed_safe_refusals": passed_refusals,
            "safe_refusal_rate": _percentage(passed_refusals, len(refusal_results)),
            "checks": len(checks),
            "passed_checks": passed_checks,
            "check_pass_rate": _percentage(passed_checks, len(checks)),
        },
        "scenarios": [result_to_dict(result) for result in results],
    }


def _unique_environments(results: list[ScenarioRunResult]) -> list[dict]:
    descriptors: dict[str, dict] = {}
    for result in results:
        if result.environment:
            descriptors[result.environment.environment_id] = result.environment.to_dict()
    return list(descriptors.values())


def _unique_agents(results: list[ScenarioRunResult]) -> list[dict]:
    agents: dict[tuple[str, str, str | None, str], dict] = {}
    for result in results:
        if result.agent:
            identity = result.agent
            key = (
                identity.display_name,
                identity.implementation,
                identity.version,
                identity.execution_mode,
            )
            agents[key] = identity.to_dict()
    return list(agents.values())


def _agent_label(agent: dict) -> str:
    name = agent.get("display_name") or "Unnamed agent"
    version = f" v{agent['version']}" if agent.get("version") else ""
    mode = f" · {agent['execution_mode']}" if agent.get("execution_mode") else ""
    return f"{name}{version}{mode}"


def _render_agent_summary(agent: dict) -> str:
    version = f' · v{escape(agent["version"])}' if agent.get("version") else ""
    return (
        f'<li><strong>{escape(agent["display_name"])}</strong>{version}'
        f'<p>{escape(agent["implementation"])} · {escape(agent["execution_mode"])}</p></li>'
    )


def _percentage(numerator: int, denominator: int) -> float:
    return round(100 * numerator / denominator, 1) if denominator else 0.0


def write_json_report(results: list[ScenarioRunResult], path: str | Path) -> Path:
    """Write a UTF-8 JSON report, creating parent directories as needed."""
    output = Path(path)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(build_report(results), indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return output


def _state_diff(result: ScenarioRunResult) -> dict:
    if result.state_diff is not None:
        return result.state_diff
    before = {row["allocation_id"]: row for row in result.initial_state.allocations}
    after = {row["allocation_id"]: row for row in result.final_state.allocations}
    return {
        "allocations_added": [after[key] for key in sorted(after.keys() - before.keys())],
        "allocations_removed": [before[key] for key in sorted(before.keys() - after.keys())],
        "allocations_changed": [
            {"before": before[key], "after": after[key]}
            for key in sorted(before.keys() & after.keys())
            if before[key] != after[key]
        ],
        "events_added": list(result.final_state.events[len(result.initial_state.events) :]),
    }


def _format_outcome(outcome: dict | None) -> str:
    if outcome is None:
        return "-"
    status = outcome.get("status_code", 0)
    code = outcome.get("error_code")
    if status == 0 and code:
        return code
    if code:
        return f"HTTP {status} ({code})"
    return f"HTTP {status}"


def render_html_report(results: list[ScenarioRunResult]) -> str:
    """Render a self-contained, escaped HTML report for local viewing."""
    report = build_report(results)
    summary = report["summary"]
    status_counts = summary["http_status_counts"]
    environment_summary = "\n".join(
        f'<li><strong>{escape(item["name"])}</strong> · v{escape(item["version"])}'
        f'<p>{escape(item["description"])}</p>'
        f'<ul>{"".join(f"<li>{escape(capability)}</li>" for capability in item["capabilities"])}</ul></li>'
        for item in report["environments"]
    ) or '<li>Trace only · no domain environment or database-state oracle was attached.</li>'
    agent_summary = "\n".join(_render_agent_summary(item) for item in report["agents"])
    agent_summary = agent_summary or '<li>Agent identity was not recorded for this run.</li>'

    cards = [
        (
            "Scenarios passed",
            f"{summary['pass_rate']}%",
            f"{summary['passed']} of {summary['total']} passed",
        ),
        (
            "Oracle invariants",
            f"{summary['check_pass_rate']}%",
            f"{summary['passed_checks']} of {summary['checks']} checks passed",
        ),
        (
            "Safe refusals",
            f"{summary['safe_refusal_rate']}%" if summary["safe_refusals"] else "n/a",
            f"{summary['passed_safe_refusals']} of {summary['safe_refusals']} refusal cases passed",
        ),
        (
            "Tool calls",
            str(summary["tool_calls"]),
            (
                f"{status_counts['2xx']} 2xx · {status_counts['4xx']} 4xx · "
                f"{status_counts['5xx']} 5xx · {summary['replayed_responses']} replayed"
            ),
        ),
    ]
    metrics = "\n".join(
        f'<article class="metric"><p>{escape(label)}</p><strong>{escape(value)}</strong>'
        f'<span>{escape(note)}</span></article>'
        for label, value, note in cards
    )

    panels = []
    for scenario, result in zip(report["scenarios"], results):
        status_label = "PASS" if scenario["passed"] else "FAIL"
        pill_class = "pass" if scenario["passed"] else "fail"
        open_attr = " open" if not scenario["passed"] else ""
        checks_html = "".join(
            f'<tr>'
            f'<td class="mono">{escape(check["name"])}</td>'
            f'<td class="{"good" if check["passed"] else "bad"}">'
            f'{"PASS" if check["passed"] else "FAIL"}</td>'
            f'<td>{escape(check["detail"])}</td>'
            f'</tr>'
            for check in scenario["checks"]
        )
        traces_rows = []
        for trace in result.tool_trace:
            flags = []
            if trace.fault_injected:
                flags.append('<span class="badge warn">fault</span>')
            if trace.headers.get("idempotency-replayed") == "true":
                flags.append('<span class="badge info">replayed</span>')
            flag_html = " ".join(flags) or '<span class="muted">-</span>'
            code_class = "good" if 200 <= trace.status_code < 300 else (
                "bad" if trace.status_code >= 500 else "muted"
            )
            traces_rows.append(
                f'<tr>'
                f'<td class="mono">{escape(trace.tool_name)}</td>'
                f'<td class="mono {code_class}">{trace.status_code}</td>'
                f'<td>{flag_html}</td>'
                f'<td><code>{escape(json.dumps(trace.arguments, sort_keys=True))}</code></td>'
                f'<td><code>{escape(json.dumps(trace.body, sort_keys=True))}</code></td>'
                f'</tr>'
            )
        traces_html = "".join(traces_rows) or '<tr><td colspan="5" class="muted">No tool calls recorded.</td></tr>'
        diff = escape(json.dumps(_state_diff(result), indent=2, sort_keys=True))
        expected_txt = escape(_format_outcome(scenario["expected"]))
        observed_txt = escape(_format_outcome(scenario["observed"]))
        category_txt = escape(scenario["category"])
        title_txt = escape(scenario["title"])
        agent_txt = escape(scenario.get("agent", {}).get("display_name", "Agent not recorded"))

        panels.append(
            f'<details class="scenario"{open_attr}>'
            f'<summary>'
            f'<span class="pill {pill_class}">{status_label}</span>'
            f'<strong class="mono">{escape(scenario["scenario_id"])}</strong>'
            f'<span class="title">{title_txt}</span>'
            f'<span class="meta">{category_txt} · {agent_txt} · {len(result.tool_trace)} calls</span>'
            f'</summary>'
            f'<div class="body">'
            f'<p class="agent">{escape(scenario["agent_message"])}</p>'
            f'<p class="outcome"><span>Expected: <code>{expected_txt}</code></span>'
            f'<span>Observed: <code>{observed_txt}</code></span></p>'
            f'<h3>Oracle checks</h3>'
            f'<div class="table-wrap"><table>'
            f'<thead><tr><th>Check</th><th>Result</th><th>Details</th></tr></thead>'
            f'<tbody>{checks_html}</tbody></table></div>'
            f'<h3>Tool trace</h3>'
            f'<div class="table-wrap"><table>'
            f'<thead><tr><th>Tool</th><th>HTTP</th><th>Flags</th><th>Arguments</th><th>Response</th></tr></thead>'
            f'<tbody>{traces_html}</tbody></table></div>'
            f'<h3>State changes</h3>'
            f'<ul>{"".join(f"<li>{escape(item)}</li>" for item in result.state_change_summary)}</ul>'
            f'<details><summary>View structured state diff</summary><pre>{diff}</pre></details>'
            f'</div></details>'
        )

    if not summary["total"]:
        heading = "No scenario runs were collected"
    elif summary["failed"] == 0:
        heading = "All scenarios passed"
    else:
        heading = f"{summary['failed']} scenario(s) failed"

    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AgentEval Gym Report</title>
<style>
:root {{
  --bg: #f6f8fa;
  --surface: #ffffff;
  --ink: #1f2328;
  --muted: #59636e;
  --line: #d1d9e0;
  --green: #1a7f37;
  --green-bg: #dafbe1;
  --red: #cf222e;
  --red-bg: #ffebe9;
  --amber: #9a6700;
  --amber-bg: #fff8c5;
  --blue: #0969da;
  --blue-bg: #ddf4ff;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}}
* {{ box-sizing: border-box; }}
body {{
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
}}
main {{ max-width: 1120px; margin: 0 auto; padding: 32px 20px 56px; }}
header {{ margin-bottom: 20px; border-bottom: 1px solid var(--line); padding-bottom: 14px; }}
h1 {{ font-size: 24px; margin: 0; letter-spacing: -0.01em; }}
header p {{ color: var(--muted); margin: 4px 0 0; }}
.metrics {{ display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 24px; }}
.metric, .scenario {{
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 8px;
}}
.metric {{ padding: 14px 16px; }}
.metric p {{ margin: 0; color: var(--muted); font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; }}
.metric strong {{ display: block; font-size: 26px; margin: 4px 0 2px; font-variant-numeric: tabular-nums; }}
.metric span {{ color: var(--muted); font-size: 12px; }}
.environment-summary {{ border: 1px solid var(--line); border-radius: 8px; background: var(--surface); padding: 14px 16px; margin-bottom: 24px; }}
.environment-summary p {{ color: var(--muted); margin: 4px 0 8px; }}
h2 {{ font-size: 16px; margin: 0 0 10px; }}
.scenario {{ margin-bottom: 8px; }}
summary {{
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
}}
summary::-webkit-details-marker {{ display: none; }}
summary:hover {{ background: #f3f6f9; border-radius: 8px; }}
.title {{ color: var(--ink); font-weight: 500; }}
.meta {{ margin-left: auto; color: var(--muted); font-size: 12px; white-space: nowrap; }}
.body {{ border-top: 1px solid var(--line); padding: 14px 16px 16px; }}
.pill, .badge {{
  display: inline-block;
  font-size: 11px;
  font-weight: 600;
  border-radius: 99px;
  padding: 2px 8px;
  font-family: var(--mono);
}}
.pass {{ color: var(--green); background: var(--green-bg); }}
.fail {{ color: var(--red); background: var(--red-bg); }}
.warn {{ color: var(--amber); background: var(--amber-bg); }}
.info {{ color: var(--blue); background: var(--blue-bg); }}
.good {{ color: var(--green); font-weight: 600; }}
.bad {{ color: var(--red); font-weight: 600; }}
.muted {{ color: var(--muted); }}
.mono {{ font-family: var(--mono); }}
.agent {{ margin: 0 0 8px; color: var(--ink); }}
.outcome {{ margin: 0 0 12px; display: flex; gap: 20px; flex-wrap: wrap; color: var(--muted); font-size: 13px; }}
.outcome code {{ color: var(--ink); background: var(--bg); padding: 1px 6px; border-radius: 4px; border: 1px solid var(--line); }}
h3 {{ font-size: 13px; margin: 14px 0 6px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }}
.table-wrap {{ overflow-x: auto; }}
table {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
th, td {{ padding: 7px 10px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }}
th {{ color: var(--muted); font-weight: 600; font-size: 12px; background: var(--bg); }}
td code {{ font-family: var(--mono); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }}
pre {{ background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 10px 12px; overflow-x: auto; font: 12px/1.45 var(--mono); margin: 0; }}
footer {{ color: var(--muted); font-size: 12px; margin-top: 24px; }}
@media (max-width: 820px) {{
  .metrics {{ grid-template-columns: repeat(2, 1fr); }}
  summary {{ flex-wrap: wrap; }}
  .meta {{ margin-left: 0; width: 100%; }}
}}
@media (max-width: 520px) {{
  .metrics {{ grid-template-columns: 1fr; }}
}}
</style>
</head>
<body>
<main>
  <header>
    <h1>AgentEval Gym</h1>
    <p>{escape(heading)} · {summary['passed']}/{summary['total']} scenario runs passed · {summary['faults_injected']} fault(s) injected</p>
  </header>
  <section class="metrics" aria-label="Evaluation metrics">
    {metrics}
  </section>
  <section class="environment-summary" aria-labelledby="environment-title">
    <h2 id="environment-title">Evaluation environment</h2>
    <ul>{environment_summary}</ul>
  </section>
  <section class="environment-summary" aria-labelledby="agent-title">
    <h2 id="agent-title">Agent under evaluation</h2>
    <ul>{agent_summary}</ul>
  </section>
  <h2>Scenario details</h2>
  {''.join(panels)}
  <footer>Verdicts come from deterministic SQLite state and invariant checks. Failed scenarios expand automatically.</footer>
</main>
</body>
</html>
"""


def write_html_report(results: list[ScenarioRunResult], path: str | Path) -> Path:
    """Write a standalone HTML evaluation report."""
    output = Path(path)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(render_html_report(results), encoding="utf-8")
    return output


def format_tool_call(trace) -> str:
    """Explain a tool call in one line for command-line QA output."""
    args = trace.arguments
    if trace.tool_name == "get_employee":
        action = f"Looked up employee {args.get('employee_id', '—')}"
    elif trace.tool_name == "get_project":
        action = f"Looked up project {args.get('project_id', '—')}"
    elif trace.tool_name == "get_availability":
        action = f"Checked capacity for {args.get('employee_id', '—')}"
    elif trace.tool_name == "list_allocations":
        action = "Checked existing allocations"
    elif trace.tool_name == "assign_resource":
        action = f"Tried to assign {args.get('employee_id', '—')} to {args.get('project_id', '—')}"
    elif trace.tool_name == "cancel_resource":
        action = f"Cancelled allocation #{args.get('allocation_id', '—')}"
    else:
        action = f"Called {trace.tool_name}"
    if trace.fault_injected:
        return f"{action}: simulated fault, HTTP {trace.status_code}"
    if trace.headers.get("idempotency-replayed") == "true":
        return f"{action}: safely replayed previous result, HTTP {trace.status_code}"
    return f"{action}: HTTP {trace.status_code}"


def render_markdown_report(results: list[ScenarioRunResult]) -> str:
    report = build_report(results)
    summary = report["summary"]
    lines = [
        "# AgentEval Gym QA Report", "",
        (
            "Environment: " + ", ".join(
                f"{item['name']} v{item['version']}" for item in report["environments"]
            )
            if report["environments"]
            else "Evaluation basis: trace only; no domain environment or state oracle was attached."
        ),
        "Agents: " + (
            ", ".join(_agent_label(item) for item in report["agents"])
            if report["agents"]
            else "identity not recorded"
        ),
        "",
        f"Scenarios: **{summary['passed']}/{summary['total']} passed** ({summary['pass_rate']}%)",
        f"Oracle checks: **{summary['passed_checks']}/{summary['checks']} passed** ({summary['check_pass_rate']}%)",
        f"Tool calls: **{summary['tool_calls']}** · HTTP 2xx: **{summary['http_status_counts']['2xx']}** · faults: **{summary['faults_injected']}** · safe replays: **{summary['replayed_responses']}**",
        "", "| Result | ID | Scenario | Checks | QA summary |", "|---|---|---|---:|---|",
    ]
    for result in results:
        verdict = "PASS" if result.passed else "FAIL"
        title = result.scenario.title if result.scenario else result.scenario_id
        title = title.replace("|", "\\|")
        checks = f"{sum(c.passed for c in result.evaluation.checks)}/{len(result.evaluation.checks)}"
        lines.append(f"| {verdict} | `{result.scenario_id}` | {title} | {checks} | {format_tool_call(result.tool_trace[-1]) if result.tool_trace else 'No tool calls'} |")
    for result in results:
        failed = [check for check in result.evaluation.checks if not check.passed]
        if failed:
            lines.extend(["", f"## {result.scenario_id}: {result.scenario.title if result.scenario else ''}", ""])
            lines.extend(f"- **{check.name}** — {check.detail}" for check in failed)
    return "\n".join(lines) + "\n"


def render_csv_report(results: list[ScenarioRunResult]) -> str:
    import csv
    import io

    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(["environment_id", "environment_name", "agent_display_name", "agent_implementation", "agent_version", "agent_execution_mode", "scenario_id", "title", "category", "result", "checks_passed", "checks_total", "tool_calls", "faults", "replays", "failed_checks"])
    for result in results:
        checks = result.evaluation.checks
        title = result.scenario.title if result.scenario else result.scenario_id
        if title.lstrip().startswith(("=", "+", "-", "@")):
            title = f"'{title}"
        writer.writerow([
            result.environment.environment_id if result.environment else "",
            result.environment.name if result.environment else "",
            result.agent.display_name if result.agent else "",
            result.agent.implementation if result.agent else "",
            result.agent.version if result.agent and result.agent.version else "",
            result.agent.execution_mode if result.agent else "",
            result.scenario_id,
            title,
            result.scenario.category if result.scenario else "general",
            "PASS" if result.passed else "FAIL",
            sum(check.passed for check in checks), len(checks), len(result.tool_trace),
            sum(trace.fault_injected for trace in result.tool_trace),
            sum(trace.headers.get("idempotency-replayed") == "true" for trace in result.tool_trace),
            "; ".join(check.name for check in checks if not check.passed),
        ])
    return output.getvalue()


def write_markdown_report(results: list[ScenarioRunResult], path: str | Path) -> Path:
    output = Path(path)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(render_markdown_report(results), encoding="utf-8")
    return output


def write_csv_report(results: list[ScenarioRunResult], path: str | Path) -> Path:
    output = Path(path)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(render_csv_report(results), encoding="utf-8-sig", newline="")
    return output


