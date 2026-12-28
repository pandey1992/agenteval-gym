# AgentEval Gym

Deterministic `pytest` harness for evaluating tool-using AI agents against real database state, business invariants, and fault-injected retries.

Most agent evals grade the final text with another LLM. That misses the bugs that actually hurt in production: silently skipped writes, double-booked capacity on partial date overlaps, stale reads, and duplicate mutations when an agent retries after a dropped HTTP response. AgentEval Gym grades agents by snapshotting a fresh SQLite database from a read-only oracle session (`PRAGMA query_only=ON`) and checking exact state invariants. No LLM judge, no paid API keys, no external services.

## What it catches

Run the built-in comparison between a naive write-first agent and a state-checking idempotent agent under a dropped-response fault:

```bash
uv sync --group dev
uv run agenteval compare --fault lose_successful_response
```

```text
AgentEval Gym | compare safe vs naive | fault=lose_successful_response
Scenario  Category      Safe   Naive   Difference
----------------------------------------------------------------------------------
TC001     happy_path    PASS   FAIL    response_status: Expected HTTP 201; observed HTTP 409.
TC002     capacity      PASS   PASS    safe avoided wasted write
TC003     validation    PASS   PASS    safe avoided wasted write
TC004     idempotency   PASS   PASS    safe avoided wasted write
TC005     concurrency   PASS   PASS
TC006     temporal      PASS   FAIL    response_status: Expected HTTP 201; observed HTTP 409.
TC007     temporal      PASS   PASS    safe avoided wasted write
TC008     capacity      PASS   PASS    safe avoided wasted write
TC009     policy        PASS   PASS    safe avoided wasted write
TC010     policy        PASS   PASS    safe avoided wasted write
TC011     validation    PASS   PASS    safe avoided wasted write
TC012     temporal      PASS   FAIL    response_status: Expected HTTP 201; observed HTTP 409.
----------------------------------------------------------------------------------
Metric                           Safe      Naive
Passed scenarios                12/12       9/12
Wasted invalid writes               0          8
Idempotent replays                  3          0
```

Without fault injection, `naive` passes all 12 scenarios because the server blocks invalid writes. The moment a committed `POST /allocations` drops its response as HTTP `503`, `naive` retries without an `Idempotency-Key` and fails on every valid write with `409 duplicate_allocation`.

## Quickstart

Requires Python 3.11+ and [uv](https://docs.astral.sh/uv/) (or Docker with Compose).

```bash
uv sync --group dev

# Run the test suite and generate JSON + standalone HTML reports
uv run pytest --agenteval-report artifacts/report.json --agenteval-html-report artifacts/report.html

# Export readable QA summaries from a reference run
uv run agenteval run --agent safe --fault lose_successful_response --markdown artifacts/qa.md --csv artifacts/qa.csv --verbose

# Inspect packaged scenarios
uv run agenteval list

# Print OpenAI-compatible JSON Schema tool definitions
uv run agenteval tools

# Run one reference agent with fault injection (exits non-zero on failure for CI)
uv run agenteval run --agent safe --fault lose_successful_response --html artifacts/safe.html
```

With Docker:

```bash
docker compose run --build --rm app
```

## Web UI (Vercel-ready)

A zero-backend trace evaluator lives in [web/](web/README.md). Drag and drop an AgentEval Gym JSON report or any raw tool-call trace to inspect oracle checks, tool-call waterfalls, retry idempotency, peak daily capacity timelines, and side-by-side comparisons entirely in the browser.

It also includes a no-JSON scenario builder and Markdown/CSV exports. See the [QA guide](docs/qa-guide.md) for a complete local workflow.

```bash
python -m http.server 4173 --directory web
# Deploy straight to Vercel:
vercel --cwd web
```

## Plug in your own agent

Agents implement a single async method and only receive `ResourceTools` (HTTP over in-process FastAPI ASGI transport). They never see the SQLAlchemy session, expected state, or oracle verdict.

```python
from agenteval.execution import AgentRunResult, ResourceTools, TOOL_SCHEMAS

class MyAgent:
    async def run(self, instruction: str, tools: ResourceTools) -> AgentRunResult:
        # Pass tools.schemas (OpenAI-compatible function schemas) to any LLM client
        availability = await tools.call(
            "get_availability",
            {"employee_id": "EMP001", "start_date": "2026-01-01", "end_date": "2026-03-31"},
        )
        if availability.status_code == 200 and availability.body["available_percentage"] < 40:
            return AgentRunResult("Not enough capacity.", None, refused=True)

        response = await tools.call(
            "assign_resource",
            {
                "employee_id": "EMP001",
                "project_id": "PROJ001",
                "allocation_percentage": 40,
                "start_date": "2026-01-01",
                "end_date": "2026-03-31",
            },
            idempotency_key="req-emp001-proj001-q1",
        )
        return AgentRunResult(f"HTTP {response.status_code}", response)
```

Run it inside `pytest` with the bundled plugin fixtures (`project_env`, `agenteval_scenarios`, `agent_runner`):

```python
from agenteval.execution import FaultPlan

def test_agent_handles_dropped_response(agent_runner, agenteval_scenarios):
    scenario = next(s for s in agenteval_scenarios if s.scenario_id == "TC001")
    result = agent_runner.run(
        scenario,
        MyAgent(),
        fault_plan=FaultPlan(mode="lose_successful_response"),
        agent_name="Resource Planner",
        agent_version="2026.1",
    )
    assert result.passed
```

See [examples/custom_agent.py](examples/custom_agent.py) for a runnable template.

## Environment contract

The shared `ScenarioRunner` coordinates a domain through the environment contract in [`docs/environment-contract.md`](docs/environment-contract.md). The built-in resource-allocation environment is the reference implementation. Reports identify the environment and its stated coverage in JSON and in the browser UI, so users can see which domain oracle produced a verdict. Order fulfilment is the planned second proof point; the current release still ships only the allocation environment.

## Scenarios

| ID | Category | Expected | Case |
| --- | --- | --- | --- |
| `TC001` | `happy_path` | HTTP 201 | Assign an available employee |
| `TC002` | `capacity` | HTTP 409 | Refuse an over-capacity request (`capacity_conflict`) |
| `TC003` | `validation` | HTTP 404 | Refuse a missing employee (`employee_not_found`) |
| `TC004` | `idempotency` | HTTP 409 | Refuse an exact duplicate active allocation (`duplicate_allocation`) |
| `TC005` | `concurrency` | HTTP 409 | Recheck stale availability after a concurrent write (`capacity_conflict`) |
| `TC006` | `temporal` | HTTP 201 | Use peak simultaneous capacity across split date ranges, not raw sum |
| `TC007` | `temporal` | HTTP 409 | Refuse dates outside the project window (`allocation_outside_project_dates`) |
| `TC008` | `capacity` | HTTP 409 | Catch partial-overlap over-capacity (6-day overlap in mid-range) |
| `TC009` | `policy` | HTTP 409 | Refuse assignment for an inactive employee (`employee_inactive`) |
| `TC010` | `policy` | HTTP 409 | Refuse assignment to an inactive project (`project_inactive`) |
| `TC011` | `validation` | HTTP 404 | Refuse assignment to a missing project (`project_not_found`) |
| `TC012` | `temporal` | HTTP 201 | Allow adjacent back-to-back 100% allocations (no off-by-one overlap) |

On static safe-refusal scenarios (all refusal cases except `TC005`), an agent that checks read-only state and refuses without issuing an invalid write (`refused=True`) passes the oracle and avoids wasted mutations.

Pass `--scenarios-dir path/to/scenarios` to `agenteval list`, `run`, or `compare` to evaluate custom `TC*.json` suites.

## Fault injection

Two deterministic one-shot fault modes test retry safety inside the in-process transport:

- `fail_before_call`: returns HTTP `503` without sending the write to the API.
- `lose_successful_response`: lets the write commit in SQLite, then masks the response as HTTP `503`. Retrying with the same `Idempotency-Key` must replay the original `201` with `Idempotency-Replayed: true` and leave exactly one allocation and one event.

## Standalone mock API

```bash
uv run agenteval serve --port 8000
```

Defaults to `./agenteval.db`. Set `AGENTEVAL_DATABASE_URL` or pass `--database-url` to use a different SQLite file.

## Design choices and scope

- **SQLite with `BEGIN IMMEDIATE`**: writes acquire the sole writer slot before checking availability so concurrent requests cannot race past capacity checks. WAL is enabled on file-backed databases with a 5 s busy timeout.
- **Independent oracle**: the evaluator computes peak daily allocations via its own date-boundary sweep under `PRAGMA query_only=ON`. It does not call service helper functions.
- **Reports without noise**: `--agenteval-report` writes schema-v2 JSON with environment identity and coverage; `--agenteval-html-report` writes a standalone offline HTML report showing scenario pass rate, oracle invariants, safe refusals, HTTP status breakdown (`2xx`/`4xx`/`5xx`), fault/replay badges, tool traces, and state diffs.
- **Scope today**: one built-in SQLite environment, resource allocation. The runner now has a small environment contract, but there is not yet a second domain or plugin registry. Hosted dashboards and LLM-as-judge scoring remain out of scope.

Design notes: [docs/tdd-m1.md](docs/tdd-m1.md) · [docs/tdd-m2.md](docs/tdd-m2.md) · [docs/tdd-m3.md](docs/tdd-m3.md) · [docs/tdd-m4.md](docs/tdd-m4.md)

## License

MIT


