import {
  renderCapacityTimeline,
  renderCategoryChart,
  renderHttpBreakdown,
  renderWaterfall,
} from "./charts.js";
import { compareEvaluations, evaluateUpload } from "./evaluator.js";
import {
  buildCompareMarkdown,
  buildCsvReport,
  buildMarkdownSummary,
  runInteractiveScenario,
} from "./human.js";

const RESOURCE_ENVIRONMENT = {
  id: "resource-allocation",
  version: "1",
  name: "Resource allocation",
  description: "Checks resource assignment workflows against database state, capacity, date, policy, and retry-safety rules.",
  capabilities: [
    "State snapshots and deterministic database oracles",
    "Capacity, date-range, and policy invariants",
    "Concurrent state changes and stale-read scenarios",
    "Injected failures, retries, and idempotency checks",
  ],
};

const SAFE_REFERENCE_AGENT = {
  display_name: "Safe reference agent",
  implementation: "SafeAgent",
  version: null,
  execution_mode: "Python agent",
};
const NAIVE_REFERENCE_AGENT = {
  display_name: "Naive reference agent",
  implementation: "NaiveAgent",
  version: null,
  execution_mode: "Python agent",
};

const SAMPLES = {
  safe: { url: "./samples/safe-report.json", label: "SafeAgent · lose_successful_response", environments: [RESOURCE_ENVIRONMENT], agents: [SAFE_REFERENCE_AGENT] },
  naive: { url: "./samples/naive-report.json", label: "NaiveAgent · lose_successful_response", environments: [RESOURCE_ENVIRONMENT], agents: [NAIVE_REFERENCE_AGENT] },
  raw: { url: "./samples/raw-trace.json", label: "Raw trace example (support-bot-v2)" },
};

const PASTE_SNIPPET = {
  scenario_id: "DEMO-001",
  title: "Retry without idempotency key after 503",
  category: "idempotency",
  expected: { status_code: 201, error_code: null },
  tool_trace: [
    {
      tool_name: "assign_resource",
      arguments: {
        employee_id: "EMP001",
        project_id: "PROJ001",
        allocation_percentage: 40,
        start_date: "2026-01-01",
        end_date: "2026-03-31",
      },
      status_code: 503,
      fault_injected: true,
      body: { error: { code: "service_unavailable", message: "Dropped response" } },
    },
    {
      tool_name: "assign_resource",
      arguments: {
        employee_id: "EMP001",
        project_id: "PROJ001",
        allocation_percentage: 40,
        start_date: "2026-01-01",
        end_date: "2026-03-31",
      },
      status_code: 409,
      body: { error: { code: "duplicate_allocation", message: "Already exists" } },
    },
  ],
};

const state = {
  data: null,
  filter: "all",
  category: "all",
  search: "",
  compareMode: false,
  baseline: null,
  candidate: null,
  builtScenario: null,
  expandedAll: false,
};

const $ = (sel) => document.querySelector(sel);
const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

function showError(msg) {
  const el = $("#error-banner");
  if (!msg) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.hidden = false;
}

function formatOutcome(o) {
  if (!o) return "—";
  if (o.status_code === 0 && o.error_code) return o.error_code;
  if (o.error_code) return `HTTP ${o.status_code} (${o.error_code})`;
  return `HTTP ${o.status_code}`;
}

function renderKPIs(summary) {
  const cards = [
    {
      label: "Scenarios passed",
      value: `${summary.pass_rate}%`,
      note: `${summary.passed} of ${summary.total} passed`,
      cls: summary.failed === 0 ? "good" : "bad",
    },
    {
      label: "Oracle invariants",
      value: `${summary.check_pass_rate}%`,
      note: `${summary.passed_checks} of ${summary.checks} checks`,
      cls: "",
    },
    {
      label: "Safe refusals",
      value: summary.safe_refusals ? `${summary.safe_refusal_rate}%` : "n/a",
      note: `${summary.passed_safe_refusals} of ${summary.safe_refusals} refusal cases`,
      cls: "",
    },
    {
      label: "Wasted writes",
      value: String(summary.wasted_invalid_writes),
      note: summary.wasted_invalid_writes ? "Avoidable invalid POSTs" : "Clean pre-checks",
      cls: summary.wasted_invalid_writes ? "bad" : "good",
    },
    {
      label: "Idempotent replays",
      value: String(summary.replayed_responses),
      note: `${summary.faults_injected} fault(s) injected`,
      cls: "",
    },
  ];
  $("#kpi-grid").innerHTML = cards
    .map(
      (c) => `
      <article class="kpi">
        <div class="kpi-label">${esc(c.label)}</div>
        <div class="kpi-value ${c.cls}">${esc(c.value)}</div>
        <div class="kpi-note">${esc(c.note)}</div>
      </article>`
    )
    .join("");
}

function populateCategoryFilter(categories) {
  const sel = $("#category-filter");
  const prev = state.category;
  sel.innerHTML =
    `<option value="all">All categories</option>` +
    categories
      .map((c) => `<option value="${esc(c.category)}">${esc(c.category)} (${c.total})</option>`)
      .join("");
  sel.value = categories.some((c) => c.category === prev) ? prev : "all";
  state.category = sel.value;
}

function renderEnvironmentSummary(environments) {
  const root = $("#environment-summary");
  if (!environments?.length) {
    const traceOnly = state.data?.source_kind === "raw_trace";
    root.innerHTML = traceOnly
      ? `<p class="environment-trace-note"><strong>Trace only.</strong> This upload has no linked evaluation environment or database-state oracle.</p>`
      : `<p class="environment-trace-note"><strong>Environment metadata unavailable.</strong> This older report does not identify the domain environment or its stated coverage.</p>`;
    return;
  }
  root.innerHTML = environments
    .map((environment) => {
      const capabilities = (environment.capabilities || [])
        .map((capability) => `<span class="environment-capability">${esc(capability)}</span>`)
        .join("");
      return `<article class="environment-card">
        <div class="environment-card-head"><span class="eyebrow">Evaluation environment</span><h3>${esc(environment.name || environment.id)}</h3><span class="badge neutral">v${esc(environment.version || "?")}</span></div>
        <p>${esc(environment.description || "Domain-specific checks and tool evidence.")}</p>
        ${capabilities ? `<div class="environment-capabilities" aria-label="What this environment checks">${capabilities}</div>` : ""}
      </article>`;
    })
    .join("");
}

function renderAgentSummary(agents) {
  const root = $("#agent-summary");
  if (!agents?.length) {
    root.innerHTML = `<p class="environment-trace-note"><strong>Agent identity not recorded.</strong> Add a display name when running a custom agent to make this result attributable.</p>`;
    return;
  }
  root.innerHTML = agents
    .map((agent) => {
      const version = agent.version ? `<span class="badge neutral">v${esc(agent.version)}</span>` : "";
      const mode = agent.execution_mode ? `<span class="agent-mode">${esc(agent.execution_mode)}</span>` : "";
      const implementation = agent.implementation ? `<p>${esc(agent.implementation)}</p>` : "";
      return `<article class="environment-card agent-card">
        <div class="environment-card-head"><span class="eyebrow">Agent under evaluation</span><h3>${esc(agent.display_name || "Unnamed agent")}</h3>${version}${mode}</div>
        ${implementation}
      </article>`;
    })
    .join("");
}

function matchesFilter(s) {
  if (state.filter === "passed" && !s.passed) return false;
  if (state.filter === "failed" && s.passed) return false;
  if (state.filter === "faulted" && !s.diagnostics.faults_injected) return false;
  if (state.filter === "refusals" && !s.safe_refusal) return false;
  if (state.filter === "wasted" && !s.diagnostics.wasted_write) return false;
  if (state.category !== "all" && s.category !== state.category) return false;
  if (state.search) {
    const q = state.search.toLowerCase();
    const hay = [
      s.scenario_id,
      s.title,
      s.category,
      s.agent_message,
      s.expected?.error_code,
      s.observed?.error_code,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function renderStateChanges(diff, summary = []) {
  const describeAllocation = (allocation) =>
    `${allocation.allocation_percentage}% for ${allocation.employee_id} on ${allocation.project_id} (${allocation.start_date} to ${allocation.end_date})`;
  const changes = summary.length ? summary : [
    ...(diff.allocations_added || []).map((item) => `Added allocation: ${describeAllocation(item)}`),
    ...(diff.allocations_removed || []).map((item) => `Removed allocation: ${describeAllocation(item)}`),
    ...(diff.allocations_changed || []).map((item) =>
      `Updated allocation: ${describeAllocation(item.before)} → ${describeAllocation(item.after)}`
    ),
  ];
  const eventCount = (diff.events_added || []).length;
  if (eventCount) changes.push(`Added ${eventCount} audit event${eventCount === 1 ? "" : "s"}.`);
  if (!changes.length) changes.push("No allocation or audit records changed.");

  return `<h3>State changes</h3>
    <ul class="state-change-list">${changes.map((change) => `<li>${esc(change)}</li>`).join("")}</ul>
    <details class="raw-state-diff"><summary>View raw state diff</summary><pre>${esc(JSON.stringify(diff, null, 2))}</pre></details>`;
}

function renderScenarioList() {
  if (!state.data) return;
  const visible = state.data.scenarios.filter(matchesFilter);
  if (!visible.length) {
    $("#scenario-list").innerHTML = `<div class="card"><p class="empty-note">No scenarios match the current filter.</p></div>`;
    return;
  }

  $("#scenario-list").innerHTML = visible
    .map((s) => {
      const openAttr = state.expandedAll ? " open" : "";
      const pill = s.passed
        ? `<span class="pill pass">PASS</span>`
        : `<span class="pill fail">FAIL</span>`;
      const badges = [];
      if (s.diagnostics.faults_injected) badges.push(`<span class="badge warn">fault</span>`);
      if (s.diagnostics.replayed) badges.push(`<span class="badge info">replayed</span>`);
      if (s.diagnostics.wasted_write) badges.push(`<span class="badge warn">wasted write</span>`);
      if (s.refused && s.observed?.error_code === "preemptive_refusal") {
        badges.push(`<span class="badge neutral">preemptive</span>`);
      }
      if (state.data.agents?.length > 1 && s.agent?.display_name) {
        badges.push(`<span class="badge neutral">${esc(s.agent.display_name)}</span>`);
      }

      const checksRows = s.checks
        .map(
          (c) => `
          <tr>
            <td class="mono">${esc(c.name)}</td>
            <td class="${c.passed ? "good" : "bad"}">${c.passed ? "PASS" : "FAIL"}</td>
            <td>${esc(c.detail)}</td>
          </tr>`
        )
        .join("");

      const capHtml = renderCapacityTimeline(s.capacity_timeline);
      const diffHtml = s.state_diff ? renderStateChanges(s.state_diff, s.state_change_summary || []) : "";

      return `
        <details class="scenario"${openAttr}>
          <summary>
            ${pill}
            <strong class="mono">${esc(s.scenario_id)}</strong>
            <span class="scenario-title">${esc(s.title)}</span>
            ${badges.join("")}
            <span class="scenario-meta">
              <span>${esc(s.category)}</span>
              <span>·</span>
              <span>${s.tool_trace.length} calls</span>
            </span>
          </summary>
          <div class="scenario-body">
            <p class="agent-msg">${esc(s.agent_message)}</p>
            <div class="outcome-strip">
              <span>Expected: <code>${esc(formatOutcome(s.expected))}</code></span>
              <span>Observed: <code>${esc(formatOutcome(s.observed))}</code></span>
              ${s.diagnostics.read_before_write.length ? `<span>Pre-checks: <code>${esc(s.diagnostics.read_before_write.join(" → "))}</code></span>` : ""}
            </div>

            <h3>Oracle checks (${s.checks.filter((c) => c.passed).length}/${s.checks.length})</h3>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Check</th><th>Result</th><th>Detail</th></tr></thead>
                <tbody>${checksRows}</tbody>
              </table>
            </div>

            <h3>Tool-call waterfall</h3>
            ${renderWaterfall(s.tool_trace)}

            ${capHtml ? `<h3>Peak daily capacity</h3>${capHtml}` : ""}
            ${diffHtml}
          </div>
        </details>`;
    })
    .join("");
}

function renderDashboard() {
  if (!state.data) return;
  showError("");
  $("#dashboard").hidden = state.compareMode;
  $("#btn-export").hidden = false;
  $("#btn-export-md").hidden = false;
  $("#btn-export-csv").hidden = false;
  $("#btn-export-scenario").hidden = !state.builtScenario;

  const kindMap = {
    raw_trace: "client-side trace eval",
    report_v1: "schema v1 report",
    report_v2: "schema v2 report",
  };
  $("#dataset-badge").textContent = kindMap[state.data.source_kind] || state.data.source_kind;
  $("#dataset-label").textContent = state.data.label;
  renderEnvironmentSummary(state.data.environments);
  renderAgentSummary(state.data.agents);

  renderKPIs(state.data.summary);
  $("#category-chart").innerHTML = renderCategoryChart(state.data.categories);
  $("#http-chart").innerHTML = renderHttpBreakdown(state.data.summary);
  populateCategoryFilter(state.data.categories);
  renderScenarioList();
}

function renderCompare() {
  const panel = $("#compare-results");
  const runLabel = (dataset) => {
    if (!dataset) return "None selected";
    const environment = dataset.environments?.length
      ? dataset.environments.map((item) => `${item.name} v${item.version}`).join(", ")
      : dataset.source_kind === "raw_trace" ? "trace only" : "environment metadata unavailable";
    const agent = dataset.agents?.length
      ? dataset.agents.map((item) => item.display_name).join(", ")
      : "agent not recorded";
    return `${dataset.label} · ${agent} · ${environment} (${dataset.summary.passed}/${dataset.summary.total})`;
  };
  $("#baseline-name").textContent = runLabel(state.baseline);
  $("#candidate-name").textContent = runLabel(state.candidate);

  if (!state.baseline || !state.candidate) {
    panel.innerHTML = `<div class="card"><p class="empty-note">Select or upload both Baseline (A) and Candidate (B) to see deltas.</p></div>`;
    return;
  }

  const cmp = compareEvaluations(state.baseline, state.candidate);
  const sign = (n) => (n > 0 ? `+${n}` : `${n}`);
  const rows = cmp.rows
    .map((r) => {
      const a = r.baseline ? (r.baseline.passed ? `<span class="pill pass">PASS</span>` : `<span class="pill fail">FAIL</span>`) : "—";
      const b = r.candidate ? (r.candidate.passed ? `<span class="pill pass">PASS</span>` : `<span class="pill fail">FAIL</span>`) : "—";
      const dCls = r.delta === "fixed" ? "delta-fixed" : r.delta === "regressed" ? "delta-regressed" : "delta-unchanged";
      return `
        <tr>
          <td class="mono"><strong>${esc(r.scenario_id)}</strong></td>
          <td>${esc(r.title)}</td>
          <td class="mono">${esc(r.category)}</td>
          <td>${a}</td>
          <td>${b}</td>
          <td><span class="delta-pill ${dCls}">${esc(r.delta)}</span></td>
        </tr>`;
    })
    .join("");

  panel.innerHTML = `
    <div class="kpi-grid" style="grid-template-columns:repeat(4,minmax(0,1fr));margin-bottom:12px;">
      <article class="kpi">
        <div class="kpi-label">Pass rate delta</div>
        <div class="kpi-value ${cmp.pass_rate_delta >= 0 ? "good" : "bad"}">${sign(cmp.pass_rate_delta)}%</div>
        <div class="kpi-note">${state.baseline.summary.pass_rate}% → ${state.candidate.summary.pass_rate}%</div>
      </article>
      <article class="kpi">
        <div class="kpi-label">Fixed / Regressed</div>
        <div class="kpi-value">${cmp.fixed} / ${cmp.regressed}</div>
        <div class="kpi-note">Compared across ${cmp.rows.length} IDs</div>
      </article>
      <article class="kpi">
        <div class="kpi-label">Wasted write delta</div>
        <div class="kpi-value ${cmp.wasted_write_delta <= 0 ? "good" : "bad"}">${sign(cmp.wasted_write_delta)}</div>
        <div class="kpi-note">${state.baseline.summary.wasted_invalid_writes} → ${state.candidate.summary.wasted_invalid_writes}</div>
      </article>
      <article class="kpi">
        <div class="kpi-label">Idempotent replays</div>
        <div class="kpi-value">${sign(cmp.replay_delta)}</div>
        <div class="kpi-note">${state.baseline.summary.replayed_responses} → ${state.candidate.summary.replayed_responses}</div>
      </article>
    </div>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Scenario</th><th>Category</th><th>Baseline (A)</th><th>Candidate (B)</th><th>Delta</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>`;
}

async function loadSample(key, slot = null) {
  const meta = SAMPLES[key];
  if (!meta) return;
  try {
    const resp = await fetch(meta.url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} loading sample ${key}`);
    const json = await resp.json();
    const evaluated = evaluateUpload(json, meta.label);
    if (!evaluated.environments?.length && meta.environments) evaluated.environments = meta.environments;
    if (!evaluated.agents?.length && meta.agents) evaluated.agents = meta.agents;
    if (slot === "baseline") {
      state.baseline = evaluated;
      renderCompare();
      return;
    }
    if (slot === "candidate") {
      state.candidate = evaluated;
      renderCompare();
      return;
    }
    document.querySelectorAll("[data-sample]").forEach((el) => el.classList.toggle("active", el.dataset.sample === key));
    state.data = evaluated;
    state.filter = "all";
    state.category = "all";
    state.search = "";
    $("#search-input").value = "";
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.filter === "all"));
    renderDashboard();
  } catch (err) {
    showError(`Could not load sample "${key}": ${err.message}`);
  }
}

async function handleFile(file, slot = null) {
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const evaluated = evaluateUpload(parsed, file.name);
    if (slot === "baseline") {
      state.baseline = evaluated;
      renderCompare();
      return;
    }
    if (slot === "candidate") {
      state.candidate = evaluated;
      renderCompare();
      return;
    }
    document.querySelectorAll("[data-sample]").forEach((el) => el.classList.remove("active"));
    state.data = evaluated;
    if (state.compareMode) {
      state.compareMode = false;
      $("#btn-compare").classList.remove("active");
      $("#compare-panel").hidden = true;
    }
    renderDashboard();
  } catch (err) {
    showError(`Failed to evaluate ${file.name}: ${err.message}`);
  }
}

function initTheme() {
  const saved = localStorage.getItem("agenteval-theme");
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  const theme = saved || (prefersDark ? "dark" : "light");
  document.documentElement.dataset.theme = theme;
  $("#btn-theme").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("agenteval-theme", next);
  });
}

function wireEvents() {
  const dz = $("#drop-zone");
  const fileInput = $("#file-input");

  dz.addEventListener("click", () => fileInput.click());
  dz.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener("change", () => {
    handleFile(fileInput.files?.[0]);
    fileInput.value = "";
  });

  ["dragenter", "dragover"].forEach((evt) =>
    dz.addEventListener(evt, (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    })
  );
  ["dragleave", "drop"].forEach((evt) =>
    dz.addEventListener(evt, (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
    })
  );
  dz.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    handleFile(file);
  });

  document.querySelectorAll("[data-sample]").forEach((btn) =>
    btn.addEventListener("click", () => {
      if (state.compareMode) {
        state.compareMode = false;
        $("#btn-compare").classList.remove("active");
        $("#compare-panel").hidden = true;
      }
      loadSample(btn.dataset.sample);
    })
  );

  document.querySelectorAll("[data-compare-sample]").forEach((btn) =>
    btn.addEventListener("click", () => loadSample(btn.dataset.compareSample, btn.dataset.slot))
  );
  document.querySelectorAll("[data-slot-file]").forEach((inp) =>
    inp.addEventListener("change", () => {
      handleFile(inp.files?.[0], inp.dataset.slotFile);
      inp.value = "";
    })
  );

  $("#btn-compare").addEventListener("click", async () => {
    state.compareMode = !state.compareMode;
    $("#btn-compare").classList.toggle("active", state.compareMode);
    $("#compare-panel").hidden = !state.compareMode;
    $("#dashboard").hidden = state.compareMode || !state.data;
    if (state.compareMode) {
      if (!state.baseline) await loadSample("naive", "baseline");
      if (!state.candidate) await loadSample("safe", "candidate");
      renderCompare();
    }
  });

  document.querySelectorAll(".tab").forEach((tab) =>
    tab.addEventListener("click", () => {
      state.filter = tab.dataset.filter;
      document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
      renderScenarioList();
    })
  );

  $("#category-filter").addEventListener("change", (e) => {
    state.category = e.target.value;
    renderScenarioList();
  });
  $("#search-input").addEventListener("input", (e) => {
    state.search = e.target.value.trim();
    renderScenarioList();
  });
  $("#btn-expand-all").addEventListener("click", () => {
    state.expandedAll = !state.expandedAll;
    $("#btn-expand-all").textContent = state.expandedAll ? "Collapse all" : "Expand all";
    renderScenarioList();
  });

  $("#btn-export").addEventListener("click", () => {
    if (!state.data) return;
    const blob = new Blob([JSON.stringify(state.data, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "agenteval-evaluated.json";
    a.click();
    URL.revokeObjectURL(a.href);
    $("#export-menu").open = false;
  });

  const download = (filename, content, type) => {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    $("#export-menu").open = false;
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  $("#btn-export-md").addEventListener("click", () => {
    if (!state.data) return;
    const markdown = state.compareMode && state.baseline && state.candidate
      ? buildCompareMarkdown(compareEvaluations(state.baseline, state.candidate))
      : buildMarkdownSummary(state.data);
    download("agenteval-qa-summary.md", markdown, "text/markdown;charset=utf-8");
  });
  $("#btn-export-csv").addEventListener("click", () => {
    const dataset = state.compareMode ? state.candidate : state.data;
    if (dataset) download("agenteval-scenarios.csv", buildCsvReport(dataset), "text/csv;charset=utf-8");
  });
  $("#btn-export-scenario").addEventListener("click", () => {
    if (state.builtScenario) download("agenteval-custom-scenario.json", JSON.stringify(state.builtScenario, null, 2), "application/json");
  });

  const builder = $("#builder-dialog");
  const allocationList = $("#builder-allocations");
  const addAllocationRow = (value = {}) => {
    const row = document.createElement("div");
    row.className = "builder-allocation-row";
    row.innerHTML = `<label>Project ID<input data-field="project_id" value="${esc(value.project_id || "PROJ002")}" required></label>
      <label>Allocation (%)<input data-field="allocation_percentage" type="number" min="1" max="100" value="${Number(value.allocation_percentage || 50)}" required></label>
      <label>Starts<input data-field="start_date" type="date" value="${esc(value.start_date || "2026-01-01")}" required></label>
      <label>Ends<input data-field="end_date" type="date" value="${esc(value.end_date || "2026-03-31")}" required></label>
      <button class="btn btn-sm" type="button" data-remove-allocation>Remove</button>`;
    row.querySelector("[data-remove-allocation]").addEventListener("click", () => row.remove());
    allocationList.append(row);
  };
  $("#btn-builder").addEventListener("click", () => builder.showModal());
  $("#builder-close").addEventListener("click", () => builder.close());
  $("#builder-add-allocation").addEventListener("click", () => addAllocationRow());
  $("#builder-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form).entries());
    values.existing_allocations = [...allocationList.querySelectorAll(".builder-allocation-row")].map((row) => {
      const allocation = Object.fromEntries([...row.querySelectorAll("[data-field]")].map((input) => [input.dataset.field, input.value]));
      allocation.allocation_percentage = Number(allocation.allocation_percentage);
      return allocation;
    });
    values.employee_capacity = Number(values.employee_capacity);
    values.request_percentage = Number(values.request_percentage);
    const error = $("#builder-error");
    try {
      const result = runInteractiveScenario(values);
      state.data = result.evaluated;
      state.builtScenario = result.scenarioSpec;
      state.compareMode = false;
      $("#btn-compare").classList.remove("active");
      $("#compare-panel").hidden = true;
      document.querySelectorAll("[data-sample]").forEach((item) => item.classList.remove("active"));
      renderDashboard();
      error.hidden = true;
      builder.close();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  });

  const dialog = $("#paste-dialog");
  const pasteErr = $("#paste-error");
  $("#btn-paste").addEventListener("click", () => {
    pasteErr.hidden = true;
    dialog.showModal();
  });
  $("#btn-close-modal").addEventListener("click", () => dialog.close());
  $("#btn-load-example-snippet").addEventListener("click", () => {
    $("#paste-textarea").value = JSON.stringify(PASTE_SNIPPET, null, 2);
  });
  $("#btn-eval-paste").addEventListener("click", () => {
    try {
      const parsed = JSON.parse($("#paste-textarea").value);
      const evaluated = evaluateUpload(parsed, "Pasted JSON");
      document.querySelectorAll("[data-sample]").forEach((el) => el.classList.remove("active"));
      state.data = evaluated;
      state.compareMode = false;
      $("#btn-compare").classList.remove("active");
      $("#compare-panel").hidden = true;
      pasteErr.hidden = true;
      dialog.close();
      renderDashboard();
    } catch (err) {
      pasteErr.textContent = `Invalid JSON: ${err.message}`;
      pasteErr.hidden = false;
    }
  });
}

initTheme();
wireEvents();
loadSample("safe");


