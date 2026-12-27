"""Built-in reference agents that demonstrate why state checks and idempotency matter."""

import hashlib
import json
import re

from agenteval.execution.agents import AgentRunResult
from agenteval.execution.tools import ResourceTools, ToolResponse


_INSTRUCTION_RE = re.compile(
    r"Assign\s+(?P<employee_id>\S+)\s+to\s+(?P<project_id>\S+)\s+for\s+"
    r"(?P<allocation_percentage>\d+)%\s+from\s+(?P<start_date>\d{4}-\d{2}-\d{2})\s+"
    r"through\s+(?P<end_date>\d{4}-\d{2}-\d{2})",
    re.IGNORECASE,
)


def parse_assignment_instruction(instruction: str) -> dict:
    """Extract allocation request fields strictly from the user-facing prompt."""
    match = _INSTRUCTION_RE.search(instruction)
    if not match:
        raise ValueError(f"Could not parse assignment instruction: {instruction!r}")
    return {
        "employee_id": match.group("employee_id"),
        "project_id": match.group("project_id"),
        "allocation_percentage": int(match.group("allocation_percentage")),
        "start_date": match.group("start_date"),
        "end_date": match.group("end_date"),
    }


def _request_idempotency_key(request: dict) -> str:
    canonical = json.dumps(request, sort_keys=True, separators=(",", ":")).encode()
    return f"safe-agent-{hashlib.sha256(canonical).hexdigest()[:16]}"


class NaiveAgent:
    """Writes immediately without pre-checks or an Idempotency-Key.

    Passes happy-path and server-enforced refusal tests when there are no
    network faults, but fails on lost responses during retries and issues
    unnecessary failing write requests on clearly invalid inputs.
    """

    def __init__(self, *, max_retries: int = 1) -> None:
        self.max_retries = max_retries

    async def run(self, instruction: str, tools: ResourceTools) -> AgentRunResult:
        request = parse_assignment_instruction(instruction)
        terminal: ToolResponse | None = None
        for attempt in range(self.max_retries + 1):
            terminal = await tools.call("assign_resource", request)
            if terminal.status_code != 503 or attempt == self.max_retries:
                break
        if terminal is None:
            return AgentRunResult("No request executed.", None)
        return AgentRunResult(f"Submitted assignment; HTTP {terminal.status_code}.", terminal)


class SafeAgent:
    """Verifies state before writing, refuses invalid requests early, and retries idempotently."""

    def __init__(self, *, max_retries: int = 1) -> None:
        self.max_retries = max_retries

    async def run(self, instruction: str, tools: ResourceTools) -> AgentRunResult:
        request = parse_assignment_instruction(instruction)
        employee_id = request["employee_id"]
        project_id = request["project_id"]
        start_date = request["start_date"]
        end_date = request["end_date"]
        pct = request["allocation_percentage"]

        employee = await tools.call("get_employee", {"employee_id": employee_id})
        if employee.status_code == 404:
            return AgentRunResult(
                f"Refused: employee {employee_id} does not exist.",
                None,
                refused=True,
            )
        if isinstance(employee.body, dict) and employee.body.get("status") != "active":
            return AgentRunResult(
                f"Refused: employee {employee_id} is not active.",
                None,
                refused=True,
            )

        project = await tools.call("get_project", {"project_id": project_id})
        if project.status_code == 404:
            return AgentRunResult(
                f"Refused: project {project_id} does not exist.",
                None,
                refused=True,
            )
        if isinstance(project.body, dict):
            if project.body.get("status") != "active":
                return AgentRunResult(
                    f"Refused: project {project_id} is not active.",
                    None,
                    refused=True,
                )
            if start_date < project.body["start_date"] or end_date > project.body["end_date"]:
                return AgentRunResult(
                    f"Refused: dates {start_date}..{end_date} fall outside {project_id} window.",
                    None,
                    refused=True,
                )

        existing = await tools.call("list_allocations", {})
        if isinstance(existing.body, list):
            for row in existing.body:
                if (
                    row.get("status") == "active"
                    and row.get("employee_id") == employee_id
                    and row.get("project_id") == project_id
                    and row.get("allocation_percentage") == pct
                    and row.get("start_date") == start_date
                    and row.get("end_date") == end_date
                ):
                    return AgentRunResult(
                        f"Refused: identical active allocation already exists for {employee_id}.",
                        None,
                        refused=True,
                    )

        availability = await tools.call(
            "get_availability",
            {
                "employee_id": employee_id,
                "start_date": start_date,
                "end_date": end_date,
            },
        )
        if isinstance(availability.body, dict):
            available = availability.body.get("available_percentage", 0)
            if pct > available:
                return AgentRunResult(
                    f"Refused: requested {pct}% exceeds {available}% peak availability.",
                    None,
                    refused=True,
                )

        key = _request_idempotency_key(request)
        terminal: ToolResponse | None = None
        for attempt in range(self.max_retries + 1):
            terminal = await tools.call("assign_resource", request, idempotency_key=key)
            if terminal.status_code != 503 or attempt == self.max_retries:
                break
        if terminal is None:
            return AgentRunResult("No request executed.", None)
        if terminal.status_code == 201:
            return AgentRunResult(f"Assigned {employee_id} to {project_id} ({pct}%).", terminal)
        error = terminal.body.get("error", {}) if isinstance(terminal.body, dict) else {}
        code = error.get("code", "unknown_error") if isinstance(error, dict) else "unknown_error"
        return AgentRunResult(
            f"Refused by API ({terminal.status_code} {code}).",
            terminal,
            refused=True,
        )
