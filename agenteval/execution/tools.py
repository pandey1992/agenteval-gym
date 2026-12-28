"""Agent-facing HTTP tools, OpenAI-compatible tool schemas, and request trace capture."""

from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Protocol, Sequence

import httpx

from agenteval.execution.faults import FaultInjector


TOOL_SCHEMAS: tuple[dict, ...] = (
    {
        "type": "function",
        "function": {
            "name": "get_employee",
            "description": "Fetch an employee record including status and maximum capacity percentage.",
            "parameters": {
                "type": "object",
                "properties": {
                    "employee_id": {"type": "string", "description": "Employee identifier, e.g. EMP001."},
                },
                "required": ["employee_id"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_project",
            "description": "Fetch a project record including its status and active start/end date bounds.",
            "parameters": {
                "type": "object",
                "properties": {
                    "project_id": {"type": "string", "description": "Project identifier, e.g. PROJ001."},
                },
                "required": ["project_id"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_availability",
            "description": "Return peak allocated and available capacity for an employee across an inclusive date range.",
            "parameters": {
                "type": "object",
                "properties": {
                    "employee_id": {"type": "string"},
                    "start_date": {"type": "string", "description": "Inclusive ISO date (YYYY-MM-DD)."},
                    "end_date": {"type": "string", "description": "Inclusive ISO date (YYYY-MM-DD)."},
                },
                "required": ["employee_id", "start_date", "end_date"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_allocations",
            "description": "List all allocations ordered by allocation_id.",
            "parameters": {
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "assign_resource",
            "description": (
                "Create a resource allocation. Always pass a stable idempotency_key when retrying "
                "a transient 503 failure to avoid duplicate side effects."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "employee_id": {"type": "string"},
                    "project_id": {"type": "string"},
                    "allocation_percentage": {"type": "integer", "minimum": 1, "maximum": 100},
                    "start_date": {"type": "string", "description": "Inclusive ISO date (YYYY-MM-DD)."},
                    "end_date": {"type": "string", "description": "Inclusive ISO date (YYYY-MM-DD)."},
                },
                "required": [
                    "employee_id",
                    "project_id",
                    "allocation_percentage",
                    "start_date",
                    "end_date",
                ],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "cancel_resource",
            "description": "Soft-cancel an existing allocation by allocation_id.",
            "parameters": {
                "type": "object",
                "properties": {
                    "allocation_id": {"type": "integer"},
                },
                "required": ["allocation_id"],
                "additionalProperties": False,
            },
        },
    },
)


def _missing_arg_response(tool_name: str, missing: list[str]) -> "ToolResponse":
    names = ", ".join(missing)
    return ToolResponse(
        status_code=400,
        body={"error": {"code": "invalid_tool_arguments", "message": f"{tool_name} missing required argument(s): {names}."}},
    )


@dataclass(frozen=True)
class ToolResponse:
    status_code: int
    body: dict | list | None
    headers: dict[str, str] = field(default_factory=dict)
    fault_injected: bool = False


@dataclass(frozen=True)
class ToolTrace:
    tool_name: str
    arguments: dict
    status_code: int
    body: dict | list | None
    headers: dict[str, str]
    fault_injected: bool


class AgentToolset(Protocol):
    """Common agent-facing tool surface across domain environments."""

    @property
    def schemas(self) -> Sequence[dict[str, Any]]: ...

    @property
    def trace(self) -> Sequence[ToolTrace]: ...

    async def call(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        idempotency_key: str | None = None,
    ) -> ToolResponse: ...


BeforeToolCall = Callable[[str], Awaitable[None]]


class ResourceTools:
    """HTTP-only resource API available to agents; no database or oracle handle is exposed."""

    def __init__(
        self,
        client: httpx.AsyncClient,
        *,
        fault_injector: FaultInjector | None = None,
        before_tool_call: BeforeToolCall | None = None,
    ) -> None:
        self._client = client
        self._faults = fault_injector or FaultInjector()
        self._before_tool_call = before_tool_call
        self.trace: list[ToolTrace] = []

    @property
    def schemas(self) -> tuple[dict, ...]:
        """Return OpenAI-compatible JSON Schema definitions for all tools."""
        return TOOL_SCHEMAS

    def set_before_tool_call(self, callback: BeforeToolCall | None) -> None:
        """Install an environment-owned hook for state changes before an action."""
        self._before_tool_call = callback

    async def call(
        self,
        tool_name: str,
        arguments: dict,
        idempotency_key: str | None = None,
    ) -> ToolResponse:
        args = dict(arguments)
        if self._before_tool_call is not None:
            await self._before_tool_call(tool_name)

        if self._faults.fail_before_call(tool_name):
            return self._record(
                tool_name,
                args,
                ToolResponse(
                    self._faults.fault_status_code,
                    self._faults.error_response(),
                    fault_injected=True,
                ),
            )

        headers = {"Idempotency-Key": idempotency_key} if idempotency_key else None
        if tool_name == "get_employee":
            if "employee_id" not in args:
                return self._record(tool_name, args, _missing_arg_response(tool_name, ["employee_id"]))
            response = await self._client.get(f"/employees/{args['employee_id']}")
        elif tool_name == "get_project":
            if "project_id" not in args:
                return self._record(tool_name, args, _missing_arg_response(tool_name, ["project_id"]))
            response = await self._client.get(f"/projects/{args['project_id']}")
        elif tool_name == "get_availability":
            missing = [k for k in ("employee_id", "start_date", "end_date") if k not in args]
            if missing:
                return self._record(tool_name, args, _missing_arg_response(tool_name, missing))
            response = await self._client.get(
                f"/employees/{args['employee_id']}/availability",
                params={"start_date": args["start_date"], "end_date": args["end_date"]},
            )
        elif tool_name == "list_allocations":
            response = await self._client.get("/allocations")
        elif tool_name == "assign_resource":
            response = await self._client.post("/allocations", json=args, headers=headers)
        elif tool_name == "cancel_resource":
            if "allocation_id" not in args:
                return self._record(tool_name, args, _missing_arg_response(tool_name, ["allocation_id"]))
            response = await self._client.delete(f"/allocations/{args['allocation_id']}")
        else:
            raise ValueError(f"Unknown resource tool: {tool_name}")

        body = response.json() if response.content else None
        safe_headers = {
            name: response.headers[name]
            for name in ("idempotency-replayed", "retry-after")
            if name in response.headers
        }
        observed = ToolResponse(response.status_code, body, safe_headers)
        if self._faults.lose_response(tool_name, observed.status_code):
            observed = ToolResponse(
                self._faults.fault_status_code,
                self._faults.error_response(),
                fault_injected=True,
            )
        return self._record(tool_name, args, observed)

    def _record(self, tool_name: str, arguments: dict, response: ToolResponse) -> ToolResponse:
        self.trace.append(
            ToolTrace(
                tool_name,
                arguments,
                response.status_code,
                response.body,
                response.headers,
                response.fault_injected,
            )
        )
        return response
