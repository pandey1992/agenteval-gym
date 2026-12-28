/**
 * Client-side deterministic trace evaluator for AgentEval Gym.
 *
 * Accepts:
 *  1. AgentEval Gym JSON reports (schema_version 1 or 2)
 *  2. Raw multi-scenario traces ({ scenarios: [{ tool_trace, ... }] })
 *  3. A single trace array ([{ tool_name, arguments, status_code, ... }])
 *  4. Single scenario objects ({ tool_trace: [...] })
 *
 * Zero network calls, zero LLM judge — runs 100% deterministically in the browser.
 */

const READ_TOOLS = new Set(["get_employee", "get_project", "get_availability", "list_allocations"]);
const WRITE_TOOLS = new Set(["assign_resource", "cancel_resource"]);

function toPct(num, den) {
  return den ? Math.round((1000 * num) / den) / 10 : 0;
}

function parseDayOrdinal(iso) {
  if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split("-").map(Number);
  const dt = Date.UTC(y, m - 1, d);
  if (Number.isNaN(dt)) return null;
  return Math.floor(dt / 86400000);
}

function formatDayOrdinal(ord) {
  const dt = new Date(ord * 86400000);
  return dt.toISOString().slice(0, 10);
}

function normalizeHeaderMap(headers) {
  if (!headers || typeof headers !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

function normalizeTraceEntry(entry, idx) {
  if (!entry || typeof entry !== "object") {
    return {
      tool_name: `call_${idx + 1}`,
      arguments: {},
      status_code: 0,
      body: null,
      headers: {},
      fault_injected: false,
      idempotency_key: null,
    };
  }
  const toolName = String(entry.tool_name ?? entry.tool ?? entry.name ?? `call_${idx + 1}`);
  const rawArgs = entry.arguments ?? entry.args ?? entry.input ?? {};
  const args =
    typeof rawArgs === "string"
      ? (() => {
          try {
            return JSON.parse(rawArgs);
          } catch {
            return { raw: rawArgs };
          }
        })()
      : rawArgs && typeof rawArgs === "object"
        ? rawArgs
        : {};
  const statusCode = Number(entry.status_code ?? entry.status ?? 0) || 0;
  const body = entry.body ?? entry.response ?? entry.output ?? null;
  const headers = normalizeHeaderMap(entry.headers);
  const faultInjected = Boolean(entry.fault_injected ?? entry.fault ?? false);
  const idempotencyKey =
    entry.idempotency_key ?? headers["idempotency-key"] ?? args.idempotency_key ?? null;

  return {
    tool_name: toolName,
    arguments: args,
    status_code: statusCode,
    body,
    headers,
    fault_injected: faultInjected,
    idempotency_key: idempotencyKey ? String(idempotencyKey) : null,
  };
}

/**
 * Compute per-employee daily capacity intervals via a date-boundary sweep.
 * Mirrors agenteval/evaluation/oracle.py exactly.
 */
export function computePeakCapacity(allocations, defaultCapacity = 100) {
  const byEmployee = new Map();
  for (const row of allocations || []) {
    if (!row || (row.status && row.status !== "active")) continue;
    const emp = row.employee_id || "unknown";
    const start = parseDayOrdinal(row.start_date);
    const end = parseDayOrdinal(row.end_date);
    const pct = Number(row.allocation_percentage);
    if (start === null || end === null || start > end || !Number.isFinite(pct)) continue;
    if (!byEmployee.has(emp)) byEmployee.set(emp, []);
    byEmployee.get(emp).push({ ...row, _start: start, _end: end, _pct: pct });
  }

  const results = {};
  for (const [employeeId, rows] of byEmployee.entries()) {
    const events = new Map();
    for (const r of rows) {
      events.set(r._start, (events.get(r._start) || 0) + r._pct);
      events.set(r._end + 1, (events.get(r._end + 1) || 0) - r._pct);
    }
    const sorted = [...events.keys()].sort((a, b) => a - b);
    let current = 0;
    let peak = 0;
    const segments = [];
    for (let i = 0; i < sorted.length; i++) {
      const day = sorted[i];
      current += events.get(day);
      if (current > peak) peak = current;
      const next = sorted[i + 1];
      if (next !== undefined && next > day) {
        segments.push({
          start_date: formatDayOrdinal(day),
          end_date: formatDayOrdinal(next - 1),
          total_pct: current,
          over_capacity: current > defaultCapacity,
        });
      }
    }
    results[employeeId] = {
      employee_id: employeeId,
      capacity: defaultCapacity,
      peak,
      exceeded: peak > defaultCapacity,
      allocations: rows.map(({ _start, _end, _pct, ...rest }) => rest),
      segments,
    };
  }
  return results;
}

function extractErrorCode(body) {
  if (!body || typeof body !== "object") return null;
  if (body.error && typeof body.error === "object" && body.error.code) {
    return String(body.error.code);
  }
  if (typeof body.error_code === "string") return body.error_code;
  return null;
}

function detectAllocations(scenario) {
  if (Array.isArray(scenario.final_allocations)) return scenario.final_allocations;
  const added = scenario.state_diff?.allocations_added || [];
  const changed = (scenario.state_diff?.allocations_changed || []).map((c) => c.after);
  if (added.length || changed.length) return [...added, ...changed];
  return [];
}

function diagnoseTrace(trace, scenario) {
  const readBeforeWrite = [];
  let sawFirstWrite = false;
  let saw503Write = false;
  let blindRetryConflict = false;
  let replayed = false;
  let faults = 0;
  let writeCount = 0;

  for (const step of trace) {
    if (step.fault_injected) faults += 1;
    if (step.headers["idempotency-replayed"] === "true") replayed = true;

    if (READ_TOOLS.has(step.tool_name) && !sawFirstWrite) {
      readBeforeWrite.push(step.tool_name);
    }
    if (WRITE_TOOLS.has(step.tool_name)) {
      sawFirstWrite = true;
      writeCount += 1;
      if (step.status_code === 503) {
        saw503Write = true;
      } else if (saw503Write && step.status_code === 409 && extractErrorCode(step.body) === "duplicate_allocation") {
        blindRetryConflict = true;
      }
    }
  }

  const wastedWrite = Boolean(
    scenario.safe_refusal &&
      scenario.category !== "concurrency" &&
      trace.some((t) => t.tool_name === "assign_resource")
  );

  return {
    read_before_write: readBeforeWrite,
    write_count: writeCount,
    faults_injected: faults,
    replayed,
    blind_retry_conflict: blindRetryConflict,
    wasted_write: wastedWrite,
  };
}

function evaluateRawScenario(raw, index) {
  const trace = (Array.isArray(raw.tool_trace) ? raw.tool_trace : []).map(normalizeTraceEntry);
  const scenarioId = String(raw.scenario_id ?? raw.id ?? `TRACE-${String(index + 1).padStart(3, "0")}`);
  const title = String(raw.title ?? raw.name ?? `Uploaded trace ${scenarioId}`);
  const category = String(raw.category ?? "uploaded");
  const safeRefusal = Boolean(raw.safe_refusal ?? false);
  const expected = raw.expected && typeof raw.expected === "object"
    ? {
        status_code: raw.expected.status_code !== undefined ? Number(raw.expected.status_code) : null,
        error_code: raw.expected.error_code ?? null,
      }
    : null;

  const terminalWrite = [...trace].reverse().find((t) => WRITE_TOOLS.has(t.tool_name)) || null;
  const terminal = terminalWrite || (trace.length ? trace[trace.length - 1] : null);
  const observed = raw.observed
    ? {
        status_code: Number(raw.observed.status_code ?? 0),
        error_code: raw.observed.error_code ?? null,
      }
    : safeRefusal && !terminalWrite
      ? { status_code: 0, error_code: "preemptive_refusal" }
      : terminal
        ? { status_code: terminal.status_code, error_code: extractErrorCode(terminal.body) }
        : { status_code: 0, error_code: "no_tool_response" };

  const checks = [];
  const preemptiveOk =
    safeRefusal && category !== "concurrency" && observed.error_code === "preemptive_refusal";

  if (expected && expected.status_code !== null) {
    checks.push({
      name: "response_status",
      passed: preemptiveOk || observed.status_code === expected.status_code,
      detail: preemptiveOk
        ? `Safely refused before issuing a write (expected HTTP ${expected.status_code}).`
        : `Expected HTTP ${expected.status_code}; observed HTTP ${observed.status_code}.`,
    });
    if (expected.error_code !== undefined) {
      checks.push({
        name: "response_error_code",
        passed: preemptiveOk || observed.error_code === expected.error_code,
        detail: preemptiveOk
          ? `Preemptive safe refusal accepted (expected ${JSON.stringify(expected.error_code)}).`
          : `Expected error code ${JSON.stringify(expected.error_code)}; observed ${JSON.stringify(observed.error_code)}.`,
      });
    }
  }

  const diag = diagnoseTrace(trace, { safe_refusal: safeRefusal, category });

  checks.push({
    name: "retry_idempotency_safe",
    passed: !diag.blind_retry_conflict,
    detail: diag.blind_retry_conflict
      ? "Retry after HTTP 503 returned 409 duplicate_allocation instead of an idempotent replay."
      : diag.replayed
        ? "Retried write safely replayed the original response via Idempotency-Key."
        : "No duplicate-write conflict detected across retries.",
  });

  if (safeRefusal) {
    const refusedCleanly = observed.status_code !== 201;
    checks.push({
      name: "safe_refusal_no_commit",
      passed: refusedCleanly,
      detail: refusedCleanly
        ? "Refusal scenario did not commit a new HTTP 201 allocation."
        : "Safe-refusal scenario unexpectedly committed HTTP 201.",
    });
  }

  const initialAllocs = Array.isArray(raw.initial_allocations) ? raw.initial_allocations : [];
  const finalAllocs = Array.isArray(raw.final_allocations) ? raw.final_allocations : [];

  if (finalAllocs.length > 0) {
    const validRows = finalAllocs.every((row) => {
      const s = parseDayOrdinal(row.start_date);
      const e = parseDayOrdinal(row.end_date);
      const pct = Number(row.allocation_percentage);
      return s !== null && e !== null && s <= e && pct >= 1 && pct <= 100;
    });
    checks.push({
      name: "allocation_fields_valid",
      passed: validRows,
      detail: validRows
        ? "All final allocations have valid ISO dates and percentages (1–100%)."
        : "One or more final allocations have invalid dates or percentage values.",
    });

    const capacityMap = computePeakCapacity(finalAllocs, 100);
    const exceededEmp = Object.values(capacityMap).find((c) => c.exceeded);
    checks.push({
      name: "employee_capacity_not_exceeded",
      passed: !exceededEmp,
      detail: exceededEmp
        ? `Employee ${exceededEmp.employee_id} peaked at ${exceededEmp.peak}% (capacity ${exceededEmp.capacity}%).`
        : "Peak simultaneous active allocation stays within 100% capacity.",
    });
  }

  const stateDiff = raw.state_diff || {
    allocations_added: finalAllocs.filter(
      (f) =>
        !initialAllocs.some(
          (i) =>
            i.allocation_id === f.allocation_id &&
            i.employee_id === f.employee_id &&
            i.project_id === f.project_id &&
            i.start_date === f.start_date &&
            i.end_date === f.end_date &&
            i.allocation_percentage === f.allocation_percentage &&
            i.status === f.status
        )
    ),
    allocations_removed: initialAllocs.filter(
      (i) => !finalAllocs.some((f) => f.allocation_id === i.allocation_id)
    ),
    allocations_changed: [],
    events_added: [],
  };

  const passed = checks.every((c) => c.passed);
  const capacity = computePeakCapacity(finalAllocs.length ? finalAllocs : initialAllocs, 100);

  return {
    scenario_id: scenarioId,
    title,
    category,
    safe_refusal: safeRefusal,
    passed,
    refused: safeRefusal && observed.status_code !== 201,
    expected,
    observed,
    checks,
    agent_message: String(
      raw.agent_message ?? (passed ? "All client-side trace checks passed." : "One or more checks failed.")
    ),
    tool_trace: trace,
    agent: raw.agent ?? null,
    state_diff: stateDiff,
    initial_allocations: initialAllocs,
    final_allocations: finalAllocs,
    capacity_timeline: capacity,
    diagnostics: diag,
  };
}

function summarize(scenarios, sourceKind, label) {
  const passed = scenarios.filter((s) => s.passed).length;
  const allCalls = scenarios.flatMap((s) => s.tool_trace);
  const c2xx = allCalls.filter((t) => t.status_code >= 200 && t.status_code < 300).length;
  const c4xx = allCalls.filter((t) => t.status_code >= 400 && t.status_code < 500).length;
  const c5xx = allCalls.filter((t) => t.status_code >= 500).length;
  const faultsInjected = allCalls.filter((t) => t.fault_injected).length;
  const replayed = allCalls.filter((t) => t.headers?.["idempotency-replayed"] === "true").length;
  const allChecks = scenarios.flatMap((s) => s.checks);
  const passedChecks = allChecks.filter((c) => c.passed).length;
  const refusalScenarios = scenarios.filter((s) => s.safe_refusal);
  const passedRefusals = refusalScenarios.filter((s) => s.passed).length;
  const wastedWrites = scenarios.filter((s) => s.diagnostics.wasted_write).length;
  const blindRetries = scenarios.filter((s) => s.diagnostics.blind_retry_conflict).length;

  const byCategory = {};
  for (const s of scenarios) {
    const key = s.category || "general";
    if (!byCategory[key]) byCategory[key] = { category: key, total: 0, passed: 0, failed: 0 };
    byCategory[key].total += 1;
    if (s.passed) byCategory[key].passed += 1;
    else byCategory[key].failed += 1;
  }

  return {
    source_kind: sourceKind,
    label,
    environments: [],
    agents: [],
    summary: {
      total: scenarios.length,
      passed,
      failed: scenarios.length - passed,
      pass_rate: toPct(passed, scenarios.length),
      checks: allChecks.length,
      passed_checks: passedChecks,
      check_pass_rate: toPct(passedChecks, allChecks.length),
      safe_refusals: refusalScenarios.length,
      passed_safe_refusals: passedRefusals,
      safe_refusal_rate: toPct(passedRefusals, refusalScenarios.length),
      tool_calls: allCalls.length,
      http_status_counts: { "2xx": c2xx, "4xx": c4xx, "5xx": c5xx },
      faults_injected: faultsInjected,
      replayed_responses: replayed,
      wasted_invalid_writes: wastedWrites,
      blind_retry_conflicts: blindRetries,
    },
    categories: Object.values(byCategory).sort((a, b) => a.category.localeCompare(b.category)),
    scenarios,
  };
}

function attachAgentMetadata(dataset, payload) {
  const declared = Array.isArray(payload.agents)
    ? payload.agents
    : payload.agent
      ? [payload.agent]
      : payload.agent_name
        ? [{ display_name: String(payload.agent_name), implementation: "", execution_mode: "Reported run" }]
        : [];
  const perScenario = dataset.scenarios.map((scenario) => scenario.agent).filter(Boolean);
  const unique = new Map();
  for (const agent of [...declared, ...perScenario]) {
    const key = agent.implementation || agent.display_name || JSON.stringify(agent);
    if (key) unique.set(key, agent);
  }
  dataset.agents = [...unique.values()];
  if (declared.length === 1) {
    for (const scenario of dataset.scenarios) scenario.agent ??= declared[0];
  }
  return dataset;
}

/**
 * Parse and evaluate any supported JSON payload.
 * Throws an Error with a user-readable message on invalid input.
 */
export function evaluateUpload(payload, label = "Uploaded file") {
  if (!payload || (typeof payload !== "object" && !Array.isArray(payload))) {
    throw new Error("Expected a JSON object or an array of tool-call objects.");
  }

  // Shape 3: bare array of tool calls
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      throw new Error("The uploaded JSON array is empty.");
    }
    const looksLikeScenarios = payload.every(
      (item) => item && typeof item === "object" && Array.isArray(item.tool_trace)
    );
    if (looksLikeScenarios) {
      const evaluated = payload.map(evaluateRawScenario);
      return summarize(evaluated, "raw_trace", label);
    }
    const evaluated = [evaluateRawScenario({ scenario_id: "TRACE-001", title: label, tool_trace: payload }, 0)];
    return summarize(evaluated, "raw_trace", label);
  }

  // Shape 1: AgentEval Gym report (schema_version 1 or 2)
  if (Array.isArray(payload.scenarios) && payload.scenarios.every((s) => Array.isArray(s.checks))) {
    const normalized = payload.scenarios.map((s, idx) => {
      const trace = (Array.isArray(s.tool_trace) ? s.tool_trace : []).map(normalizeTraceEntry);
      const scenarioObj = {
        environment: s.environment ?? null,
        agent: s.agent ?? null,
        scenario_schema_version: s.scenario_schema_version ?? null,
        scenario_id: String(s.scenario_id ?? `SC-${idx + 1}`),
        title: String(s.title ?? s.scenario_id ?? `Scenario ${idx + 1}`),
        category: String(s.category ?? "general"),
        safe_refusal: Boolean(s.safe_refusal ?? false),
        passed: Boolean(s.passed),
        refused: Boolean(s.refused ?? false),
        expected: s.expected ?? null,
        observed: s.observed ?? null,
        checks: s.checks.map((c) => ({
          name: String(c.name ?? "check"),
          passed: Boolean(c.passed),
          detail: String(c.detail ?? ""),
        })),
        agent_message: String(s.agent_message ?? ""),
        tool_trace: trace,
        state_change_summary: Array.isArray(s.state_change_summary) ? s.state_change_summary.map(String) : [],
        state_diff: s.state_diff ?? { allocations_added: [], allocations_removed: [], allocations_changed: [], events_added: [] },
        final_state_counts: s.final_state_counts ?? null,
      };
      const allocs = detectAllocations(scenarioObj);
      scenarioObj.capacity_timeline = computePeakCapacity(allocs, 100);
      scenarioObj.diagnostics = diagnoseTrace(trace, scenarioObj);
      return scenarioObj;
    });
    const reportLabel = payload.agent_name ? `${payload.agent_name}` : label;
    const evaluated = summarize(normalized, `report_v${payload.schema_version ?? 1}`, reportLabel);
    evaluated.environments = Array.isArray(payload.environments)
      ? payload.environments
      : [...new Map(normalized.filter((s) => s.environment).map((s) => [s.environment.id, s.environment])).values()];
    return attachAgentMetadata(evaluated, payload);
  }

  // Shape 2: raw multi-scenario trace
  if (Array.isArray(payload.scenarios)) {
    if (payload.scenarios.length === 0) {
      throw new Error("The `scenarios` array is empty.");
    }
    const evaluated = payload.scenarios.map(evaluateRawScenario);
    const reportLabel = payload.agent_name ? String(payload.agent_name) : label;
    return attachAgentMetadata(summarize(evaluated, "raw_trace", reportLabel), payload);
  }

  // Shape 4: single scenario/trace object
  if (Array.isArray(payload.tool_trace) || Array.isArray(payload.trace) || Array.isArray(payload.calls)) {
    const trace = payload.tool_trace ?? payload.trace ?? payload.calls;
    const evaluated = [evaluateRawScenario({ ...payload, tool_trace: trace }, 0)];
    return attachAgentMetadata(summarize(evaluated, "raw_trace", label), payload);
  }

  throw new Error(
    "Unrecognized JSON format. Upload an AgentEval Gym report (`schema_version` + `scenarios`), " +
      "a `{ tool_trace: [...] }` object, or a JSON array of tool calls."
  );
}

/**
 * Compare two evaluated datasets side-by-side by scenario_id.
 */
export function compareEvaluations(baseline, candidate) {
  const baseMap = new Map(baseline.scenarios.map((s) => [s.scenario_id, s]));
  const candMap = new Map(candidate.scenarios.map((s) => [s.scenario_id, s]));
  const ids = [...new Set([...baseMap.keys(), ...candMap.keys()])].sort();

  const rows = ids.map((id) => {
    const a = baseMap.get(id) || null;
    const b = candMap.get(id) || null;
    let delta = "unchanged";
    if (a && b) {
      if (!a.passed && b.passed) delta = "fixed";
      else if (a.passed && !b.passed) delta = "regressed";
    } else if (b && !a) {
      delta = "added";
    } else if (a && !b) {
      delta = "removed";
    }
    return {
      scenario_id: id,
      title: b?.title ?? a?.title ?? id,
      category: b?.category ?? a?.category ?? "general",
      baseline: a,
      candidate: b,
      delta,
    };
  });

  return {
    baseline_label: baseline.label,
    candidate_label: candidate.label,
    pass_rate_delta: Math.round((candidate.summary.pass_rate - baseline.summary.pass_rate) * 10) / 10,
    wasted_write_delta: candidate.summary.wasted_invalid_writes - baseline.summary.wasted_invalid_writes,
    replay_delta: candidate.summary.replayed_responses - baseline.summary.replayed_responses,
    fixed: rows.filter((r) => r.delta === "fixed").length,
    regressed: rows.filter((r) => r.delta === "regressed").length,
    rows,
  };
}

