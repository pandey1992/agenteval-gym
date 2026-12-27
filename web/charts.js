/**
 * Lightweight, zero-dependency HTML/SVG visualizations for AgentEval Gym UI.
 */

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Stacked horizontal bar chart of pass/fail counts by scenario category.
 */
export function renderCategoryChart(categories) {
  if (!categories.length) {
    return `<p class="empty-note">No categories to display.</p>`;
  }
  const rows = categories
    .map((cat) => {
      const passPct = cat.total ? (100 * cat.passed) / cat.total : 0;
      const failPct = cat.total ? (100 * cat.failed) / cat.total : 0;
      return `
        <div class="cat-row">
          <div class="cat-label">
            <span class="mono">${esc(cat.category)}</span>
            <span class="muted">${cat.passed}/${cat.total}</span>
          </div>
          <div class="bar-track" role="img" aria-label="${esc(cat.category)}: ${cat.passed} passed, ${cat.failed} failed">
            ${passPct > 0 ? `<div class="bar-fill pass-bg" style="width:${passPct.toFixed(1)}%"></div>` : ""}
            ${failPct > 0 ? `<div class="bar-fill fail-bg" style="width:${failPct.toFixed(1)}%"></div>` : ""}
          </div>
        </div>`;
    })
    .join("");
  return `<div class="cat-chart">${rows}</div>`;
}

/**
 * Segmented bar + SVG ring showing HTTP status distribution and fault/replay counts.
 */
export function renderHttpBreakdown(summary) {
  const { "2xx": ok, "4xx": client, "5xx": server } = summary.http_status_counts;
  const total = summary.tool_calls || 0;
  const p2 = total ? (100 * ok) / total : 0;
  const p4 = total ? (100 * client) / total : 0;
  const p5 = total ? (100 * server) / total : 0;

  return `
    <div class="http-chart">
      <div class="bar-track bar-lg" role="img" aria-label="HTTP status breakdown: ${ok} 2xx, ${client} 4xx, ${server} 5xx">
        ${p2 > 0 ? `<div class="bar-fill s2xx" style="width:${p2.toFixed(1)}%"></div>` : ""}
        ${p4 > 0 ? `<div class="bar-fill s4xx" style="width:${p4.toFixed(1)}%"></div>` : ""}
        ${p5 > 0 ? `<div class="bar-fill s5xx" style="width:${p5.toFixed(1)}%"></div>` : ""}
      </div>
      <div class="legend-grid">
        <div class="legend-item">
          <span class="dot s2xx"></span>
          <span>2xx OK / Created</span>
          <strong class="mono">${ok}</strong>
        </div>
        <div class="legend-item">
          <span class="dot s4xx"></span>
          <span>4xx Refusal / Conflict</span>
          <strong class="mono">${client}</strong>
        </div>
        <div class="legend-item">
          <span class="dot s5xx"></span>
          <span>5xx Fault / Unavailable</span>
          <strong class="mono">${server}</strong>
        </div>
        <div class="legend-item">
          <span class="dot replay-dot"></span>
          <span>Idempotent Replays</span>
          <strong class="mono">${summary.replayed_responses}</strong>
        </div>
      </div>
    </div>`;
}

/**
 * Interactive tool-call step timeline for a single scenario.
 */
export function renderWaterfall(trace) {
  if (!trace || !trace.length) {
    return `<p class="empty-note">No tool calls recorded.</p>`;
  }
  const steps = trace
    .map((step, i) => {
      const codeClass =
        step.status_code >= 200 && step.status_code < 300
          ? "s2xx"
          : step.status_code >= 500
            ? "s5xx"
            : "s4xx";
      const badges = [];
      if (step.fault_injected) badges.push(`<span class="badge warn">fault</span>`);
      if (step.headers?.["idempotency-replayed"] === "true") {
        badges.push(`<span class="badge info">replayed</span>`);
      }
      if (step.idempotency_key) {
        badges.push(`<span class="badge neutral">key</span>`);
      }
      return `
        <div class="wf-step">
          <div class="wf-index mono">${i + 1}</div>
          <div class="wf-rail"><span class="wf-node ${codeClass}"></span></div>
          <div class="wf-content">
            <div class="wf-head">
              <strong class="mono">${esc(step.tool_name)}</strong>
              <span class="pill-code ${codeClass}">${step.status_code || "—"}</span>
              ${badges.join("")}
            </div>
            <div class="wf-io">
              <details>
                <summary>args &amp; response</summary>
                <div class="wf-json-grid">
                  <div>
                    <div class="wf-json-label">Arguments</div>
                    <pre>${esc(JSON.stringify(step.arguments, null, 2))}</pre>
                  </div>
                  <div>
                    <div class="wf-json-label">Response</div>
                    <pre>${esc(JSON.stringify(step.body, null, 2))}</pre>
                  </div>
                </div>
              </details>
            </div>
          </div>
        </div>`;
    })
    .join("");
  return `<div class="waterfall">${steps}</div>`;
}

/**
 * Daily peak-capacity SVG bar strip per employee across overlapping allocation segments.
 */
export function renderCapacityTimeline(capacityMap) {
  const employees = Object.values(capacityMap || {});
  if (!employees.length) return "";

  return employees
    .map((emp) => {
      const segs = emp.segments || [];
      if (!segs.length) return "";
      const maxLoad = Math.max(emp.capacity, emp.peak, 100);
      const bars = segs
        .map((seg) => {
          const height = Math.max(6, Math.round((seg.total_pct / maxLoad) * 64));
          const cls = seg.over_capacity ? "cap-bar over" : seg.total_pct === emp.capacity ? "cap-bar exact" : "cap-bar ok";
          return `
            <div class="cap-seg" title="${esc(seg.start_date)} to ${esc(seg.end_date)}: ${seg.total_pct}%">
              <div class="cap-bar-wrap">
                <div class="${cls}" style="height:${height}px"></div>
              </div>
              <div class="cap-pct mono">${seg.total_pct}%</div>
              <div class="cap-dates">${esc(seg.start_date.slice(5))}<br>${esc(seg.end_date.slice(5))}</div>
            </div>`;
        })
        .join("");
      const limitBottom = Math.round((emp.capacity / maxLoad) * 64);
      return `
        <div class="cap-card">
          <div class="cap-head">
            <strong class="mono">${esc(emp.employee_id)}</strong>
            <span class="${emp.exceeded ? "bad" : "good"}">
              Peak ${emp.peak}% / ${emp.capacity}%${emp.exceeded ? " (OVER)" : ""}
            </span>
          </div>
          <div class="cap-strip">
            <div class="cap-limit-line" style="bottom:${limitBottom + 38}px"><span>${emp.capacity}%</span></div>
            ${bars}
          </div>
        </div>`;
    })
    .join("");
}
