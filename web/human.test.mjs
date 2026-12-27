import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCsvReport,
  buildMarkdownSummary,
  describeStep,
  runInteractiveScenario,
} from "./human.js";

test("human formatter explains tool calls and replayed responses", () => {
  const step = describeStep({
    tool_name: "assign_resource",
    arguments: { employee_id: "EMP001", project_id: "PROJ001", allocation_percentage: 40 },
    status_code: 201,
    headers: { "idempotency-replayed": "true" },
  });
  assert.match(step.action, /Retried booking EMP001 on PROJ001 at 40%/);
  assert.match(step.outcome, /replayed/);
});

test("scenario builder computes a safe capacity refusal and valid scenario definition", () => {
  const { evaluated, scenarioSpec } = runInteractiveScenario({
    request_percentage: 30,
    existing_allocations: [{ project_id: "PROJ002", allocation_percentage: 80, start_date: "2026-01-01", end_date: "2026-03-31" }],
  });
  assert.equal(evaluated.scenarios[0].expected.status_code, 409);
  assert.equal(evaluated.scenarios[0].passed, true);
  assert.equal(scenarioSpec.expected.error_code, "capacity_conflict");
  assert.equal(scenarioSpec.initial_state.allocations.length, 1);
});

test("Markdown and CSV exports carry QA-ready scenario results", () => {
  const { evaluated } = runInteractiveScenario({ agent_mode: "naive", fault_mode: "lose_successful_response" });
  const markdown = buildMarkdownSummary(evaluated);
  const csv = buildCsvReport(evaluated);
  assert.match(markdown, /Scenarios passed/);
  assert.match(csv, /scenario_id,title,category,result/);
  assert.match(csv, /TC_CUSTOM/);
});

test("builder rejects reversed dates and invalid existing allocation percentages", () => {
  assert.throws(
    () => runInteractiveScenario({ existing_allocations: [{ allocation_percentage: 20, start_date: "2026-04-01", end_date: "2026-03-01" }] }),
    /must start on or before it ends/
  );
  assert.throws(
    () => runInteractiveScenario({ existing_allocations: [{ allocation_percentage: 101, start_date: "2026-01-01", end_date: "2026-03-01" }] }),
    /between 1% and 100%/
  );
});

test("CSV quotes spreadsheet formula-like scenario titles", () => {
  const { evaluated } = runInteractiveScenario({ title: "=HYPERLINK(\"https://example.test\")" });
  assert.match(buildCsvReport(evaluated), /'=HYPERLINK/);
});

