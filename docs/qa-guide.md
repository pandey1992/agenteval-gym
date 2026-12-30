# QA guide

This guide covers the local evaluator, the browser review UI, and the scenario builder. The standard workflow needs no model API key or hosted service.

When viewing a report, check the **Evaluation environment** card above the metrics. It names the domain and lists the checks that environment claims to cover. A raw trace upload is labeled **Trace only** because it has no linked domain oracle or database-state evidence.

Check the **Agent under evaluation** card as well. Python runs use an explicit `agent_name` when supplied, then `agent.display_name`, `agent.name`, or the agent class name; `agent_version` is optional. These fields appear in JSON, HTML, Markdown, and CSV output. They identify the implementation without recording prompts, credentials, or model API keys.

## 1. Install and run the reference suite

```powershell
$uvScripts = python -c "import sysconfig; print(sysconfig.get_path('scripts', scheme='nt_user'))"
$uvExe = Join-Path $uvScripts "uv.exe"
& $uvExe sync --locked --group dev
& $uvExe run agenteval compare --fault lose_successful_response
```

The comparison runs the safe and naive reference agents over the packaged benchmark set. Review pass counts, wasted invalid writes, and idempotent replays. A 4xx is not automatically a failed scenario: the expected safe refusal and final database state determine the verdict.

## 2. Create reviewer-friendly CLI exports

```powershell
& $uvExe run agenteval run --agent safe --fault lose_successful_response `
  --verbose --html artifacts\qa.html --markdown artifacts\qa.md --csv artifacts\qa.csv
```

- `--verbose` prints one plain-language line for each tool call.
- `--html` writes a standalone visual report with scenario diagnostics and state diffs.
- `--markdown` writes a compact summary and failed checks for an issue or pull request.
- `--csv` writes one row per scenario for spreadsheet review.

## 3. Review in the browser

```powershell
python -m http.server 4173 --directory web
```

Open `http://localhost:4173`, choose Safe or Naive, then use result/category filters and search. Expand a scenario to inspect expected versus observed outcomes, oracle checks, tool-call steps, capacity timeline, and database changes. **Compare two** loads a baseline and candidate so QA can review fixes and regressions side by side. Markdown and CSV exports are available from the toolbar.

## 4. Build a scenario without writing JSON

Choose **Scenario Builder** and enter employee/project states, date ranges, requested allocation, existing allocations, and a fault mode. Select the Safe or Naive reference behavior and run the browser simulation. The dashboard labels the selected simulated agent. This builder does not execute a custom Python agent; use the pytest fixture or Python runner for that. **Download scenario** saves the generated definition in the repository's supported scenario format when you want to add it to a benchmark suite.

The builder is a browser-side deterministic simulator. It is useful for exploring cases and exporting a scenario definition; use the Python runner and oracle when validating changes to the actual API implementation.

## 5. Verify outputs

Run the project tests:

```powershell
& $uvExe run pytest
```

Check that the CLI test creates JSON, HTML, Markdown, and CSV files; that the builder rejects invalid date ranges; and that the browser can open a bundled report and export Markdown/CSV. Browser inputs remain local to the page.


