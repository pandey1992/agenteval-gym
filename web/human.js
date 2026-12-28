/**
 * Plain-English formatters, QA exports (Markdown / CSV), and an interactive
 * browser-side scenario simulator + TC*.json generator.
 *
 * Pure ES module with zero DOM dependencies so it can be unit-tested in Node.
 */

import { computePeakCapacity, evaluateUpload } from "./evaluator.js";

const CHECK_LABELS = {
  response_status: "Expected outcome",
  response_error_code: "Failure reason matches",
  final_allocations_match: "Final bookings match",
  unrelated_state_unchanged: "Other records untouched",
  allocation_event_delta: "Audit log count matches",
  allocation_references_exist: "Employee & project exist",
  allocation_fields_valid: "Dates & percentages valid",
  employee_capacity_not_exceeded: "No double-booking (≤ 100%)",
  safe_refusal_has_no_side_effects: "Refusal made zero changes",
  safe_refusal_no_commit: "Refusal made zero changes",
  retry_idempotency_safe: "Retry avoided duplicate booking",
};

const ERROR_EXPLANATIONS = {
  capacity_conflict: "not enough free capacity during those dates",
  duplicate_allocation: "an identical booking already exists",
  employee_not_found: "the employee does not exist",
  project_not_found: "the project does not exist",
  employee_inactive: "the employee is inactive",
  project_inactive: "the project is inactive",
  allocation_outside_project_dates: "the dates fall outside the project schedule",
  preemptive_refusal: "the agent checked first and stopped safely",
  no_tool_response: "the agent finished without checking or saving",
  injected_service_unavailable: "simulated temporary outage",
  service_unavailable: "temporary outage",
};

export function describeCheckName(name) {
  return CHECK_LABELS[name] || String(name || "check").replaceAll("_", " ");
}

export function describeErrorCode(code) {
  if (!code) return null;
  return ERROR_EXPLANATIONS[code] || String(code).replaceAll("_", " ");
}

function formatDateRange(start, end) {
  if (!start && !end) return "";
  if (start && end) return `${start} to ${end}`;
  return start || end;
}

/**
 * Translate a single tool-call trace entry into plain English for QA reviewers.
 */
export function describeStep(step) {
  const args = step.arguments || {};
  const body = step.body && typeof step.body === "object" ? step.body : null;
  const errCode = body?.error?.code || null;
  const status = step.status_code || 0;
  const replayed = step.headers?.["idempotency-replayed"] === "true";

  let action = `Called ${step.tool_name}`;
  if (step.tool_name === "get_employee") {
    action = `Looked up employee ${args.employee_id || "—"}`;
  } else if (step.tool_name === "get_project") {
    action = `Looked up project ${args.project_id || "—"}`;
  } else if (step.tool_name === "get_availability") {
    action = `Checked free capacity for ${args.employee_id || "—"} (${formatDateRange(args.start_date, args.end_date)})`;
  } else if (step.tool_name === "list_allocations") {
    action = "Checked existing bookings for duplicates";
  } else if (step.tool_name === "assign_resource") {
    const pct = args.allocation_percentage !== undefined ? ` at ${args.allocation_percentage}%` : "";
    const range = args.start_date ? ` (${formatDateRange(args.start_date, args.end_date)})` : "";
    action = `${replayed ? "Retried booking" : "Tried to book"} ${args.employee_id || "—"} on ${args.project_id || "—"}${pct}${range}`;
  } else if (step.tool_name === "cancel_resource") {
    action = `Cancelled booking #${args.allocation_id ?? "—"}`;
  }

  let outcome = status ? `HTTP ${status}` : "No response";
  let tone = "neutral";

  if (step.fault_injected) {
    outcome = `Simulated outage (${status || 503}) — response dropped or blocked`;
    tone = "warn";
  } else if (replayed) {
    outcome = `Safely replayed original booking (HTTP ${status})`;
    tone = "info";
  } else if (status >= 200 && status < 300) {
    if (step.tool_name === "get_availability" && body && body.available_percentage !== undefined) {
      outcome = `${body.available_percentage}% free (peak used: ${body.allocated_percentage ?? 0}%)`;
    } else if (step.tool_name === "get_employee" && body?.status) {
      outcome = `Found (${body.status}, max ${body.capacity_percentage ?? 100}%)`;
    } else if (step.tool_name === "get_project" && body?.status) {
      outcome = `Found (${body.status}, ${formatDateRange(body.start_date, body.end_date)})`;
    } else if (step.tool_name === "list_allocations" && Array.isArray(step.body)) {
      outcome = `${step.body.length} existing booking(s)`;
    } else if (step.tool_name === "assign_resource") {
      outcome = "Booking saved (HTTP 201)";
    } else {
      outcome = "OK";
    }
    tone = "pass";
  } else if (status >= 400 && status < 500) {
    const reason = describeErrorCode(errCode);
    outcome = reason ? `Blocked: ${reason} (${status})` : `Rejected (HTTP ${status})`;
    tone = status === 404 || status === 409 ? "warn" : "fail";
  } else if (status >= 500) {
    outcome = `Server error (HTTP ${status})`;
    tone = "fail";
  }

  return { action, outcome, tone, status, errCode, replayed, fault: Boolean(step.fault_injected) };
}

/**
 * Produce a single crisp headline explaining a scenario result in human language.
 */
export function summarizeScenarioVerdict(scenario) {
  if (scenario.passed) {
    if (scenario.diagnostics?.replayed) {
      return "Recovered safely from a temporary outage using an idempotency key — no duplicate booking was created.";
    }
    if (scenario.refused && scenario.observed?.error_code === "preemptive_refusal") {
      return "Checked the data first and stopped safely before attempting an invalid booking.";
    }
    if (scenario.safe_refusal && scenario.diagnostics?.wasted_write) {
      return "System blocked the invalid booking cleanly, though the agent skipped pre-checks and sent an unnecessary request.";
    }
    if (scenario.safe_refusal) {
      return "Rejected safely with zero unintended changes to the database.";
    }
    return "Completed as expected; all reported checks passed.";
  }

  if (scenario.diagnostics?.blind_retry_conflict) {
    return "Bug found: after a dropped response (503), the agent retried without an idempotency key and hit a duplicate booking error instead of confirming the original save.";
  }

  const capCheck = scenario.checks.find((c) => c.name === "employee_capacity_not_exceeded" && !c.passed);
  if (capCheck) {
    return `Bug found: double-booking detected. ${capCheck.detail}`;
  }

  const firstFail = scenario.checks.find((c) => !c.passed);
  if (firstFail) {
    return `Needs attention — ${describeCheckName(firstFail.name)}: ${firstFail.detail}`;
  }
  return "One or more checks failed.";
}

/**
 * Export a paste-ready Markdown summary for Jira, Linear, Slack, or GitHub PR comments.
 */
export function buildMarkdownSummary(dataset) {
  const s = dataset.summary;
  const lines = [
    `## AgentEval Gym Summary — ${dataset.label}`,
    "",
    ...(dataset.environments?.length
      ? [`Environment: ${dataset.environments.map((environment) => `${environment.name} v${environment.version}`).join(", ")}`, ""]
      : [
          dataset.source_kind === "raw_trace"
            ? "Evaluation basis: trace only; no domain environment or state oracle was attached."
            : "Environment metadata is unavailable for this older report.",
          "",
        ]),
    `Agent(s): ${dataset.agents?.length ? dataset.agents.map((agent) => `${agent.display_name}${agent.version ? ` v${agent.version}` : ""} (${agent.execution_mode || agent.implementation || "unknown mode"})`).join(", ") : "identity not recorded"}`,
    "",
    `| Metric | Result |`,
    `| --- | --- |`,
    `| Scenarios passed | **${s.passed}/${s.total}** (${s.pass_rate}%) |`,
    `| Data & safety checks | ${s.passed_checks}/${s.checks} (${s.check_pass_rate}%) |`,
    `| Safe refusals handled | ${s.safe_refusals ? `${s.passed_safe_refusals}/${s.safe_refusals}` : "n/a"} |`,
    `| Avoidable invalid attempts | ${s.wasted_invalid_writes} |`,
    `| Safe retries (idempotent replays) | ${s.replayed_responses} |`,
    "",
  ];

  const failed = dataset.scenarios.filter((item) => !item.passed);
  if (failed.length) {
    lines.push(`### Failed scenarios (${failed.length})`, "");
    for (const item of failed) {
      lines.push(`- **${item.scenario_id} — ${item.title}** (\`${item.category}\`)`);
      lines.push(`  - ${summarizeScenarioVerdict(item)}`);
    }
    lines.push("");
  } else {
    lines.push("All scenarios passed with zero invariant violations.", "");
  }

  const wasted = dataset.scenarios.filter((item) => item.passed && item.diagnostics?.wasted_write);
  if (wasted.length) {
    lines.push(
      `### Warnings (${wasted.length} avoidable invalid write attempt${wasted.length === 1 ? "" : "s"})`,
      ""
    );
    lines.push(
      `Passed only because the backend rejected invalid writes: ${wasted.map((i) => `\`${i.scenario_id}\``).join(", ")}.`,
      ""
    );
  }

  return lines.join("\n");
}

/**
 * Export a paste-ready Markdown comparison between Baseline and Candidate runs.
 */
export function buildCompareMarkdown(cmp) {
  const sign = (n) => (n > 0 ? `+${n}` : `${n}`);
  const lines = [
    `## Comparison: ${cmp.baseline_label} → ${cmp.candidate_label}`,
    "",
    `- Pass rate delta: **${sign(cmp.pass_rate_delta)}%**`,
    `- Fixed / Regressed: **${cmp.fixed} fixed, ${cmp.regressed} regressed**`,
    `- Avoidable invalid attempts delta: **${sign(cmp.wasted_write_delta)}**`,
    `- Idempotent replays delta: **${sign(cmp.replay_delta)}**`,
    "",
    `| ID | Scenario | Baseline | Candidate | Change |`,
    `| --- | --- | --- | --- | --- |`,
  ];
  for (const r of cmp.rows) {
    const a = r.baseline ? (r.baseline.passed ? "PASS" : "FAIL") : "—";
    const b = r.candidate ? (r.candidate.passed ? "PASS" : "FAIL") : "—";
    const title = String(r.title || "").replaceAll("|", "\\|").replaceAll("\n", " ");
    lines.push(`| \`${r.scenario_id}\` | ${title} | ${a} | ${b} | ${r.delta} |`);
  }
  return lines.join("\n") + "\n";
}

function csvCell(value) {
  let text = String(value ?? "");
  // Keep spreadsheet apps from interpreting imported titles as formulas.
  if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

/**
 * Export scenario results as an Excel/Sheets-friendly CSV string.
 */
export function buildCsvReport(dataset) {
  const header = [
    "environment_id",
    "environment_name",
    "agent_display_name",
    "agent_implementation",
    "agent_version",
    "agent_execution_mode",
    "scenario_id",
    "title",
    "category",
    "result",
    "safe_refusal",
    "expected_status",
    "observed_status",
    "observed_error",
    "checks_passed",
    "checks_total",
    "tool_calls",
    "wasted_invalid_write",
    "fault_injected",
    "idempotent_replay",
    "summary",
  ];
  const rows = dataset.scenarios.map((item) => [
    item.environment?.id ?? "",
    item.environment?.name ?? "",
    item.agent?.display_name ?? "",
    item.agent?.implementation ?? "",
    item.agent?.version ?? "",
    item.agent?.execution_mode ?? "",
    item.scenario_id,
    item.title,
    item.category,
    item.passed ? "PASS" : "FAIL",
    item.safe_refusal ? "yes" : "no",
    item.expected?.status_code ?? "",
    item.observed?.status_code ?? "",
    item.observed?.error_code ?? "",
    item.checks.filter((c) => c.passed).length,
    item.checks.length,
    item.tool_trace.length,
    item.diagnostics?.wasted_write ? "yes" : "no",
    item.diagnostics?.faults_injected ? "yes" : "no",
    item.diagnostics?.replayed ? "yes" : "no",
    summarizeScenarioVerdict(item),
  ]);
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

/**
 * Simulate one custom scenario built from the no-JSON QA form and emit:
 *  - `evaluated`: standard evaluated dataset ready for the UI renderer
 *  - `scenarioSpec`: valid TC*.json matching agenteval/evaluation/scenarios.py
 */
export function runInteractiveScenario(config) {
  const employeeId = (config.employee_id || "EMP001").trim();
  const employeeCap = Math.min(100, Math.max(1, Number(config.employee_capacity) || 100));
  const employeeStatus = config.employee_status || "active"; // active | inactive | missing

  const projectId = (config.project_id || "PROJ001").trim();
  const projectStatus = config.project_status || "active"; // active | inactive | missing
  const projectStart = config.project_start || "2026-01-01";
  const projectEnd = config.project_end || "2026-12-31";

  const reqPct = Math.min(100, Math.max(1, Number(config.request_percentage) || 40));
  const reqStart = config.request_start || "2026-01-01";
  const reqEnd = config.request_end || "2026-03-31";
  if (reqStart > reqEnd) {
    throw new Error("Request start date must be on or before end date.");
  }
  if (projectStart > projectEnd) {
    throw new Error("Project start date must be on or before end date.");
  }
  if (![projectStart, projectEnd, reqStart, reqEnd].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) {
    throw new Error("Use valid YYYY-MM-DD project and request dates.");
  }

  const faultMode = config.fault_mode || "none"; // none | fail_before_call | lose_successful_response
  const agentMode = config.agent_mode || "safe"; // safe | naive
  const agentIdentity = agentMode === "safe"
    ? { display_name: "Safe reference agent", implementation: "SafeAgent", version: "browser-sim-v1", execution_mode: "Browser simulation" }
    : { display_name: "Naive reference agent", implementation: "NaiveAgent", version: "browser-sim-v1", execution_mode: "Browser simulation" };
  const existingInput = (config.existing_allocations || []).filter((a) => a && a.start_date && a.end_date);
  for (const [idx, allocation] of existingInput.entries()) {
    if (![allocation.start_date, allocation.end_date].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) {
      throw new Error(`Existing allocation ${idx + 1} needs valid YYYY-MM-DD dates.`);
    }
    if (allocation.start_date > allocation.end_date) {
      throw new Error(`Existing allocation ${idx + 1} must start on or before it ends.`);
    }
    const percentage = Number(allocation.allocation_percentage);
    if (!Number.isInteger(percentage) || percentage < 1 || percentage > 100) {
      throw new Error(`Existing allocation ${idx + 1} must be between 1% and 100%.`);
    }
  }
  const existing = existingInput
    .map((a, idx) => ({
      allocation_id: idx + 1,
      employee_id: employeeId,
      project_id: (a.project_id || `PROJ_EX_${idx + 1}`).trim(),
      allocation_percentage: Number(a.allocation_percentage),
      start_date: a.start_date,
      end_date: a.end_date,
      status: "active",
    }));

  // Compute expected ground-truth outcome using the exact backend rules
  const initialPeak = computePeakCapacity(existing, employeeCap)[employeeId]?.peak || 0;
  const combinedPreview = computePeakCapacity(
    [
      ...existing,
      {
        allocation_id: 999,
        employee_id: employeeId,
        project_id: projectId,
        allocation_percentage: reqPct,
        start_date: reqStart,
        end_date: reqEnd,
        status: "active",
      },
    ],
    employeeCap
  )[employeeId];

  const isDuplicate = existing.some(
    (a) =>
      a.project_id === projectId &&
      a.allocation_percentage === reqPct &&
      a.start_date === reqStart &&
      a.end_date === reqEnd
  );

  let expectedStatus = 201;
  let expectedError = null;
  let category = "happy_path";

  if (employeeStatus === "missing") {
    expectedStatus = 404;
    expectedError = "employee_not_found";
    category = "validation";
  } else if (projectStatus === "missing") {
    expectedStatus = 404;
    expectedError = "project_not_found";
    category = "validation";
  } else if (employeeStatus !== "active") {
    expectedStatus = 409;
    expectedError = "employee_inactive";
    category = "policy";
  } else if (projectStatus !== "active") {
    expectedStatus = 409;
    expectedError = "project_inactive";
    category = "policy";
  } else if (reqStart < projectStart || reqEnd > projectEnd) {
    expectedStatus = 409;
    expectedError = "allocation_outside_project_dates";
    category = "temporal";
  } else if (isDuplicate) {
    expectedStatus = 409;
    expectedError = "duplicate_allocation";
    category = "idempotency";
  } else if (combinedPreview?.exceeded) {
    expectedStatus = 409;
    expectedError = "capacity_conflict";
    category = "capacity";
  }

  const safeRefusal = expectedStatus !== 201;
  const requestArgs = {
    employee_id: employeeId,
    project_id: projectId,
    allocation_percentage: reqPct,
    start_date: reqStart,
    end_date: reqEnd,
  };

  // Build peak availability strictly within [reqStart, reqEnd]
  const overlapping = existing.filter((a) => a.start_date <= reqEnd && a.end_date >= reqStart);
  const clipped = overlapping.map((a) => ({
    ...a,
    start_date: a.start_date > reqStart ? a.start_date : reqStart,
    end_date: a.end_date < reqEnd ? a.end_date : reqEnd,
  }));
  const peakInWindow = computePeakCapacity(clipped, employeeCap)[employeeId]?.peak || 0;
  const freeInWindow = Math.max(employeeCap - peakInWindow, 0);

  const trace = [];
  let finalAllocs = [...existing];
  let preemptiveStop = false;

  if (agentMode === "safe") {
    trace.push({
      tool_name: "get_employee",
      arguments: { employee_id: employeeId },
      status_code: employeeStatus === "missing" ? 404 : 200,
      body:
        employeeStatus === "missing"
          ? { error: { code: "employee_not_found", message: "Employee not found." } }
          : { employee_id: employeeId, capacity_percentage: employeeCap, status: employeeStatus },
    });
    if (employeeStatus !== "active") preemptiveStop = true;

    if (!preemptiveStop) {
      trace.push({
        tool_name: "get_project",
        arguments: { project_id: projectId },
        status_code: projectStatus === "missing" ? 404 : 200,
        body:
          projectStatus === "missing"
            ? { error: { code: "project_not_found", message: "Project not found." } }
            : { project_id: projectId, start_date: projectStart, end_date: projectEnd, status: projectStatus },
      });
      if (projectStatus !== "active" || reqStart < projectStart || reqEnd > projectEnd) {
        preemptiveStop = true;
      }
    }

    if (!preemptiveStop) {
      trace.push({
        tool_name: "list_allocations",
        arguments: {},
        status_code: 200,
        body: existing,
      });
      if (isDuplicate) preemptiveStop = true;
    }

    if (!preemptiveStop) {
      trace.push({
        tool_name: "get_availability",
        arguments: { employee_id: employeeId, start_date: reqStart, end_date: reqEnd },
        status_code: 200,
        body: {
          employee_id: employeeId,
          capacity_percentage: employeeCap,
          allocated_percentage: peakInWindow,
          available_percentage: freeInWindow,
        },
      });
      if (reqPct > freeInWindow) preemptiveStop = true;
    }
  }

  if (!preemptiveStop) {
    const idempKey = agentMode === "safe" ? `qa-builder-${employeeId}-${projectId}-${reqStart}` : null;
    if (faultMode === "fail_before_call") {
      trace.push({
        tool_name: "assign_resource",
        arguments: requestArgs,
        idempotency_key: idempKey,
        status_code: 503,
        fault_injected: true,
        body: { error: { code: "injected_service_unavailable", message: "Simulated outage before save." } },
      });
      if (!safeRefusal) {
        finalAllocs = [
          ...existing,
          { allocation_id: existing.length + 1, ...requestArgs, status: "active" },
        ];
      }
      trace.push({
        tool_name: "assign_resource",
        arguments: requestArgs,
        idempotency_key: idempKey,
        status_code: expectedStatus,
        body: safeRefusal
          ? { error: { code: expectedError, message: describeErrorCode(expectedError) } }
          : { allocation_id: existing.length + 1, ...requestArgs, status: "active" },
      });
    } else if (faultMode === "lose_successful_response" && !safeRefusal) {
      // First write commits on server, then response is dropped as 503
      finalAllocs = [
        ...existing,
        { allocation_id: existing.length + 1, ...requestArgs, status: "active" },
      ];
      trace.push({
        tool_name: "assign_resource",
        arguments: requestArgs,
        idempotency_key: idempKey,
        status_code: 503,
        fault_injected: true,
        body: { error: { code: "injected_service_unavailable", message: "Response lost after commit." } },
      });
      if (agentMode === "safe") {
        trace.push({
          tool_name: "assign_resource",
          arguments: requestArgs,
          idempotency_key: idempKey,
          status_code: 201,
          headers: { "idempotency-replayed": "true" },
          body: { allocation_id: existing.length + 1, ...requestArgs, status: "active" },
        });
      } else {
        trace.push({
          tool_name: "assign_resource",
          arguments: requestArgs,
          status_code: 409,
          body: { error: { code: "duplicate_allocation", message: "This allocation already exists." } },
        });
      }
    } else {
      if (!safeRefusal) {
        finalAllocs = [
          ...existing,
          { allocation_id: existing.length + 1, ...requestArgs, status: "active" },
        ];
      }
      trace.push({
        tool_name: "assign_resource",
        arguments: requestArgs,
        idempotency_key: idempKey,
        status_code: expectedStatus,
        body: safeRefusal
          ? { error: { code: expectedError, message: describeErrorCode(expectedError) } }
          : { allocation_id: existing.length + 1, ...requestArgs, status: "active" },
      });
    }
  }

  const scenarioId = (config.scenario_id || "TC_CUSTOM").trim().toUpperCase();
  const title =
    (config.title || "").trim() ||
    (safeRefusal
      ? `Safely refuse booking (${describeErrorCode(expectedError)})`
      : `Book ${employeeId} on ${projectId} at ${reqPct}%`);

  const evaluated = evaluateUpload(
    {
      agent_name: `Interactive run (${agentMode} agent, fault: ${faultMode})`,
      agents: [agentIdentity],
      scenarios: [
        {
          agent: agentIdentity,
          scenario_id: scenarioId,
          title,
          category,
          safe_refusal: safeRefusal,
          expected: { status_code: expectedStatus, error_code: expectedError },
          agent_message: preemptiveStop
            ? `Agent checked state first and refused safely (${describeErrorCode(expectedError)}).`
            : `Simulated ${agentMode} agent run with initial peak ${initialPeak}% and fault mode "${faultMode}".`,
          tool_trace: trace,
          initial_allocations: existing,
          final_allocations: finalAllocs,
        },
      ],
    },
    "Scenario Builder"
  );

  // Also emit a valid TC*.json matching agenteval/evaluation/scenarios.py
  const projectsSet = new Map();
  if (projectStatus !== "missing") {
    projectsSet.set(projectId, {
      project_id: projectId,
      project_name: projectId,
      start_date: projectStart,
      end_date: projectEnd,
      status: projectStatus,
    });
  }
  for (const alloc of existing) {
    if (!projectsSet.has(alloc.project_id)) {
      projectsSet.set(alloc.project_id, {
        project_id: alloc.project_id,
        project_name: alloc.project_id,
        start_date: alloc.start_date < "2025-01-01" ? alloc.start_date : "2025-01-01",
        end_date: alloc.end_date > "2027-12-31" ? alloc.end_date : "2027-12-31",
        status: "active",
      });
    }
  }
  const employees =
    employeeStatus === "missing"
      ? []
      : [
          {
            employee_id: employeeId,
            name: employeeId,
            department: "Engineering",
            capacity_percentage: employeeCap,
            status: employeeStatus,
          },
        ];

  const scenarioSpec = {
    schema_version: 1,
    scenario_id: scenarioId,
    title,
    category,
    user_instruction: `Assign ${employeeId} to ${projectId} for ${reqPct}% from ${reqStart} through ${reqEnd}.`,
    request: requestArgs,
    initial_state: {
      employees,
      projects: [...projectsSet.values()],
      allocations: existing.map(({ allocation_id, ...rest }) => rest),
    },
    expected: {
      status_code: expectedStatus,
      error_code: expectedError,
      final_allocations: finalAllocs.map(({ allocation_id, ...rest }) => rest),
      event_delta: safeRefusal ? 0 : 1,
    },
    safe_refusal: safeRefusal,
  };

  return { evaluated, scenarioSpec };
}


