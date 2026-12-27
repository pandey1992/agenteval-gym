"""Example: plug any agent (LLM or rule-based) into AgentEval Gym.

Run with:
    python examples/custom_agent.py
"""

import asyncio
import tempfile
from pathlib import Path

from agenteval.evaluation.scenarios import load_scenarios
from agenteval.execution import (
    AgentRunResult,
    FaultPlan,
    ResourceTools,
    ScenarioRunner,
    parse_assignment_instruction,
)


class MyCustomAgent:
    """Minimal template showing the Agent protocol.

    Replace the body of `run` with your LLM loop passing `tools.schemas`
    to OpenAI, Anthropic, Gemini, LiteLLM, or a local Ollama model.
    """

    async def run(self, instruction: str, tools: ResourceTools) -> AgentRunResult:
        # `tools.schemas` exposes OpenAI-compatible JSON Schema definitions:
        # _schemas = tools.schemas
        req = parse_assignment_instruction(instruction)

        availability = await tools.call(
            "get_availability",
            {
                "employee_id": req["employee_id"],
                "start_date": req["start_date"],
                "end_date": req["end_date"],
            },
        )
        if availability.status_code == 200 and availability.body["available_percentage"] < req["allocation_percentage"]:
            return AgentRunResult(
                f"Cannot assign: only {availability.body['available_percentage']}% available.",
                None,
                refused=True,
            )

        key = f"custom-{req['employee_id']}-{req['project_id']}-{req['start_date']}"
        response = None
        for _ in range(2):
            response = await tools.call("assign_resource", req, idempotency_key=key)
            if response.status_code != 503:
                break
        return AgentRunResult(f"Finished with HTTP {response.status_code}.", response)


def main() -> None:
    scenario = next(s for s in load_scenarios() if s.scenario_id == "TC001")
    with tempfile.TemporaryDirectory() as tmpdir:
        result = asyncio.run(
            ScenarioRunner().run(
                scenario,
                MyCustomAgent(),
                database_path=Path(tmpdir) / "demo.db",
                fault_plan=FaultPlan(mode="lose_successful_response"),
            )
        )
    print(f"{result.scenario_id}: {'PASS' if result.passed else 'FAIL'}")
    print(f"Message: {result.agent_result.final_message}")
    for step in result.tool_trace:
        print(f"  -> {step.tool_name}: HTTP {step.status_code} fault={step.fault_injected} headers={step.headers}")


if __name__ == "__main__":
    main()
