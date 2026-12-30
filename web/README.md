# AgentEval Gym Web UI

Zero-backend, static trace evaluator and visualizer designed to deploy cleanly on Vercel.

All parsing, invariant checks, peak-capacity date sweeps, and comparisons run locally in the browser. Uploaded traces never leave the user's machine.

## Supported inputs

- **AgentEval Gym reports** (`schema_version` 1 or 2 from `agenteval run --json` or `pytest --agenteval-report`).
- **Raw multi-scenario traces** (`{ "scenarios": [{ "scenario_id", "tool_trace", "expected?", "final_allocations?" }] }`).
- **Single trace object or JSON array** (`{ "tool_trace": [...] }` or `[{ "tool_name", "arguments", "status_code", "body?" }]`).

Reports with environment metadata show the environment name, version, and coverage above the metrics. Raw traces are labeled as trace-only. Older reports without environment metadata are labeled separately, since their domain coverage cannot be identified from the report.

## Run locally

```bash
python -m http.server 4173 --directory web
```

Open `http://localhost:4173`.

## QA workflow

1. Open a bundled sample or drop a report into the page.
2. Use the category, result, fault, and search filters to narrow the review. Expand a scenario for its checks, readable tool-call waterfall, capacity timeline, and database state diff.
3. Select **Compare two** to compare baseline and candidate runs.
4. Select **Scenario Builder** to create a case without editing JSON. Set employee/project status, dates, requested capacity, existing bookings, an optional fault, and the Safe or Naive simulated agent. The result is labeled **Browser simulation**; this does not execute a custom Python agent. Use the Python runner or pytest adapter for a real custom-agent run. Use **Download scenario** when you want to save the generated fixture.
5. Export a concise Markdown summary for issue trackers or a CSV table for spreadsheets. JSON export preserves the complete evaluated dataset.

All browser-side evaluation and scenario simulation stay in the browser. File contents are not sent to a service.

## Deploy to Vercel

Option A — CLI:

```bash
vercel --cwd web
```

Option B — GitHub import in Vercel:

- Set **Root Directory** to `web`
- Leave **Build Command** empty
- Leave **Output Directory** as `.` (preconfigured in `web/vercel.json`)

No environment variables or backend services are required.

## Refresh bundled samples

```bash
uv run agenteval run --agent safe --fault lose_successful_response --json web/samples/safe-report.json
uv run agenteval run --agent naive --fault lose_successful_response --json web/samples/naive-report.json
```


