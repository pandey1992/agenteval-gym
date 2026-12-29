FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:0.13.7 /uv /uvx /bin/
WORKDIR /app
RUN groupadd -g 10001 appuser && useradd -m -u 10001 -g appuser appuser
COPY pyproject.toml uv.lock README.md LICENSE ./
COPY agenteval ./agenteval
COPY benchmarks ./benchmarks
COPY tests ./tests
COPY docs ./docs
RUN chown -R appuser:appuser /app
USER appuser
ENV UV_LINK_MODE=copy PYTHONDONTWRITEBYTECODE=1
RUN uv sync --locked --group dev
CMD ["uv", "run", "pytest"]