"""Command-line interface for running benchmarks, comparing agents, and exporting tool schemas."""

import argparse
import asyncio
import json
import sys
import tempfile
from pathlib import Path
from typing import Sequence

from agenteval.evaluation.scenarios import ScenarioSpec, load_scenarios
from agenteval.execution.baselines import NaiveAgent, SafeAgent
from agenteval.execution.faults import FaultPlan
from agenteval.execution.runner import ScenarioRunResult, ScenarioRunner
from agenteval.execution.tools import TOOL_SCHEMAS
from agenteval.reporting import (
    format_tool_call,
    write_csv_report,
    write_html_report,
    write_json_report,
    write_markdown_report,
)


def _build_agent(name: str):
    if name == "safe":
        return SafeAgent()
    if name == "naive":
        return NaiveAgent()
    raise ValueError(f"Unknown agent: {name}")


def _build_fault(mode: str) -> FaultPlan | None:
    if mode == "none":
        return None
    if mode in ("fail_before_call", "lose_successful_response"):
        return FaultPlan(mode=mode)
    raise ValueError(f"Unknown fault mode: {mode}")


def _run_suite(
    agent_name: str,
    scenarios: list[ScenarioSpec],
    fault_mode: str,
) -> list[ScenarioRunResult]:
    runner = ScenarioRunner()
    results: list[ScenarioRunResult] = []
    with tempfile.TemporaryDirectory(prefix="agenteval-") as tmpdir:
        for scenario in scenarios:
            agent = _build_agent(agent_name)
            fault_plan = _build_fault(fault_mode)
            db_path = Path(tmpdir) / f"{agent_name}-{scenario.scenario_id}.db"
            result = asyncio.run(
                runner.run(scenario, agent, database_path=db_path, fault_plan=fault_plan)
            )
            results.append(result)
    return results


def _count_wasted_writes(results: list[ScenarioRunResult]) -> int:
    total = 0
    for result in results:
        scenario = result.scenario
        if scenario is None or not scenario.safe_refusal or scenario.state_changes_before_action:
            continue
        total += sum(1 for trace in result.tool_trace if trace.tool_name == "assign_resource")
    return total


def _failure_note(result: ScenarioRunResult) -> str:
    failed = [check for check in result.evaluation.checks if not check.passed]
    if not failed:
        if result.agent_result.refused and result.agent_result.terminal_response is None:
            return "preemptive refusal"
        replayed = any(t.headers.get("idempotency-replayed") == "true" for t in result.tool_trace)
        if replayed:
            return "idempotent replay (201)"
        return ""
    first = failed[0]
    return f"{first.name}: {first.detail}"


def _cmd_list(args: argparse.Namespace) -> int:
    scenarios = load_scenarios(args.scenarios_dir)
    print(f"{'ID':<7} {'Category':<13} {'Expected':<9} {'Refusal':<8} Title")
    print("-" * 78)
    for scenario in scenarios:
        expected = f"HTTP {scenario.expected.status_code}"
        refusal = "yes" if scenario.safe_refusal else "no"
        print(f"{scenario.scenario_id:<7} {scenario.category:<13} {expected:<9} {refusal:<8} {scenario.title}")
    print(f"\n{len(scenarios)} scenarios loaded.")
    return 0


def _cmd_tools(_args: argparse.Namespace) -> int:
    print(json.dumps(list(TOOL_SCHEMAS), indent=2))
    return 0


def _cmd_run(args: argparse.Namespace) -> int:
    scenarios = load_scenarios(args.scenarios_dir)
    results = _run_suite(args.agent, scenarios, args.fault)

    passed = sum(result.passed for result in results)
    wasted_writes = _count_wasted_writes(results)
    replays = sum(
        1
        for result in results
        for trace in result.tool_trace
        if trace.headers.get("idempotency-replayed") == "true"
    )

    agent_label = results[0].agent.display_name if results and results[0].agent else args.agent
    print(f"AgentEval Gym | agent={agent_label} | fault={args.fault}")
    print(f"{'Scenario':<9} {'Category':<13} {'Result':<6} {'Calls':>5}  Notes")
    print("-" * 78)
    for result in results:
        category = result.scenario.category if result.scenario else "-"
        status = "PASS" if result.passed else "FAIL"
        note = _failure_note(result)
        print(f"{result.scenario_id:<9} {category:<13} {status:<6} {len(result.tool_trace):>5}  {note}")
        if args.verbose:
            for trace in result.tool_trace:
                print(f"  - {format_tool_call(trace)}")
    print("-" * 78)
    print(
        f"Passed: {passed}/{len(results)} | "
        f"Wasted invalid writes: {wasted_writes} | "
        f"Idempotent replays: {replays}"
    )

    if args.json:
        out = write_json_report(results, args.json)
        print(f"JSON report: {out}")
    if args.html:
        out = write_html_report(results, args.html)
        print(f"HTML report: {out}")
    if args.markdown:
        out = write_markdown_report(results, args.markdown)
        print(f"Markdown report: {out}")
    if args.csv:
        out = write_csv_report(results, args.csv)
        print(f"CSV report: {out}")

    return 0 if passed == len(results) else 1


def _cmd_compare(args: argparse.Namespace) -> int:
    scenarios = load_scenarios(args.scenarios_dir)
    safe_results = _run_suite("safe", scenarios, args.fault)
    naive_results = _run_suite("naive", scenarios, args.fault)

    print(f"AgentEval Gym | compare safe vs naive | fault={args.fault}")
    print(f"{'Scenario':<9} {'Category':<13} {'Safe':<6} {'Naive':<6}  Difference")
    print("-" * 82)
    for safe_res, naive_res in zip(safe_results, naive_results):
        category = safe_res.scenario.category if safe_res.scenario else "-"
        safe_status = "PASS" if safe_res.passed else "FAIL"
        naive_status = "PASS" if naive_res.passed else "FAIL"
        diff = _failure_note(naive_res) if not naive_res.passed else (
            "safe avoided wasted write" if (
                safe_res.scenario
                and safe_res.scenario.safe_refusal
                and not safe_res.scenario.state_changes_before_action
                and not any(t.tool_name == "assign_resource" for t in safe_res.tool_trace)
                and any(t.tool_name == "assign_resource" for t in naive_res.tool_trace)
            ) else ""
        )
        print(f"{safe_res.scenario_id:<9} {category:<13} {safe_status:<6} {naive_status:<6}  {diff}")

    safe_passed = sum(r.passed for r in safe_results)
    naive_passed = sum(r.passed for r in naive_results)
    safe_wasted = _count_wasted_writes(safe_results)
    naive_wasted = _count_wasted_writes(naive_results)
    safe_replays = sum(
        1 for r in safe_results for t in r.tool_trace if t.headers.get("idempotency-replayed") == "true"
    )
    naive_replays = sum(
        1 for r in naive_results for t in r.tool_trace if t.headers.get("idempotency-replayed") == "true"
    )

    print("-" * 82)
    print(f"{'Metric':<26} {'Safe':>10} {'Naive':>10}")
    print(f"{'Passed scenarios':<26} {f'{safe_passed}/{len(scenarios)}':>10} {f'{naive_passed}/{len(scenarios)}':>10}")
    print(f"{'Wasted invalid writes':<26} {safe_wasted:>10} {naive_wasted:>10}")
    print(f"{'Idempotent replays':<26} {safe_replays:>10} {naive_replays:>10}")

    if args.json:
        out = write_json_report(safe_results, args.json)
        print(f"\nSafe JSON report: {out}")
    if args.html:
        out = write_html_report(safe_results, args.html)
        print(f"Safe HTML report: {out}")
    if args.markdown:
        out = write_markdown_report(safe_results, args.markdown)
        print(f"Safe Markdown report: {out}")
    if args.csv:
        out = write_csv_report(safe_results, args.csv)
        print(f"Safe CSV report: {out}")
    return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    import uvicorn

    from agenteval.api import create_app

    app = create_app(args.database_url)
    uvicorn.run(app, host=args.host, port=args.port)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="agenteval",
        description="Deterministic evaluation harness for stateful AI agents.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    list_parser = sub.add_parser("list", help="list packaged benchmark scenarios")
    list_parser.add_argument("--scenarios-dir", default=None, help="custom scenario directory")
    list_parser.set_defaults(func=_cmd_list)

    tools_parser = sub.add_parser("tools", help="print OpenAI-compatible tool JSON schemas")
    tools_parser.set_defaults(func=_cmd_tools)

    run_parser = sub.add_parser("run", help="run a reference agent against the benchmark suite")
    run_parser.add_argument("--agent", choices=("safe", "naive"), default="safe")
    run_parser.add_argument(
        "--fault",
        choices=("none", "fail_before_call", "lose_successful_response"),
        default="none",
    )
    run_parser.add_argument("--scenarios-dir", default=None, help="custom scenario directory")
    run_parser.add_argument("--json", metavar="PATH", default=None, help="write JSON report")
    run_parser.add_argument("--html", metavar="PATH", default=None, help="write HTML report")
    run_parser.add_argument("--markdown", metavar="PATH", default=None, help="write Markdown QA report")
    run_parser.add_argument("--csv", metavar="PATH", default=None, help="write CSV QA report")
    run_parser.add_argument("--verbose", action="store_true", help="show human-readable tool-call details")
    run_parser.set_defaults(func=_cmd_run)

    compare_parser = sub.add_parser(
        "compare",
        help="compare safe vs naive reference agents side-by-side",
    )
    compare_parser.add_argument(
        "--fault",
        choices=("none", "fail_before_call", "lose_successful_response"),
        default="lose_successful_response",
    )
    compare_parser.add_argument("--scenarios-dir", default=None, help="custom scenario directory")
    compare_parser.add_argument("--json", metavar="PATH", default=None, help="write safe agent JSON report")
    compare_parser.add_argument("--html", metavar="PATH", default=None, help="write safe agent HTML report")
    compare_parser.add_argument("--markdown", metavar="PATH", default=None, help="write safe agent Markdown report")
    compare_parser.add_argument("--csv", metavar="PATH", default=None, help="write safe agent CSV report")
    compare_parser.set_defaults(func=_cmd_compare)

    serve_parser = sub.add_parser("serve", help="start the local FastAPI resource mock API")
    serve_parser.add_argument("--host", default="127.0.0.1")
    serve_parser.add_argument("--port", type=int, default=8000)
    serve_parser.add_argument("--database-url", default=None)
    serve_parser.set_defaults(func=_cmd_serve)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())


