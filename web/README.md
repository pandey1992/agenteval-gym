# AgentEval Gym Web UI

Zero-backend, static trace evaluator and visualizer designed to deploy cleanly on Vercel.

All parsing, invariant checks, peak-capacity date sweeps, and comparisons run locally in the browser. Uploaded traces never leave the user's machine.

## Supported inputs

- **AgentEval Gym reports** (`schema_version` 1 or 2 from `agenteval run --json` or `pytest --agenteval-report`).
- **Raw multi-scenario traces** (`{ "scenarios": [{ "scenario_id", "tool_trace", "expected?", "final_allocations?" }] }`).
- **Single trace object or JSON array** (`{ "tool_trace": [...] }` or `[{ "tool_name", "arguments", "status_code", "body?" }]`).

## Run locally

```bash
python -m http.server 4173 --directory web
```

Open `http://localhost:4173`.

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
