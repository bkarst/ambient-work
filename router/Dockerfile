# The LiteLLM proxy with the Ambient Work callback. Build from the repository root, because the
# callback loads the redaction rules it shares with the worker from packages/redaction:
#   docker build -f router/Dockerfile -t ambient-proxy .
FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/uv
# The image keeps the repository's layout, so the callback finds the rules where it does in development.
WORKDIR /app/router
ENV UV_PYTHON_DOWNLOADS=never UV_COMPILE_BYTECODE=1
# The lock file pins LiteLLM inside the range the callback is tested against.
COPY router/pyproject.toml router/uv.lock ./
RUN uv sync --frozen --no-dev --extra proxy --extra s3
COPY router/ ./
COPY packages/redaction /app/packages/redaction
ENV PATH=/app/router/.venv/bin:$PATH PYTHONUNBUFFERED=1
RUN useradd --create-home ambient && mkdir /state && chown ambient /state
USER ambient
# 4000: the proxy. 9464: callback metrics, when AMBIENT_CALLBACK_METRICS_PORT is set.
EXPOSE 4000 9464
CMD ["litellm", "--config", "config.dev.yaml", "--port", "4000"]
