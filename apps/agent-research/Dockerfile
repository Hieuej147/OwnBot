FROM ghcr.io/astral-sh/uv:0.13.12@sha256:9a080616fc96583cc7014041433121eec66b0e00d255a25b4d9ba81397716fbb AS uv
FROM python:3.13.17-slim-trixie@sha256:d98cc29d3266e535dd9da1099688d9cb3ca4753813571e071763d17725460962 AS dependencies

COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_DOWNLOADS=never
WORKDIR /workspace/apps/agent-research
COPY apps/agent-research/pyproject.toml apps/agent-research/uv.lock ./
COPY packages/agent-kit/pyproject.toml /workspace/packages/agent-kit/
# The lock also selects Agent Kit's test extra as a mandatory transitive dependency.
# Use the in-tree Kit via PYTHONPATH so uv only installs locked third-party wheels.
RUN uv sync --frozen --no-build --no-cache --extra postgres --no-install-package ownbot-agent-kit

FROM python:3.13.17-slim-trixie@sha256:d98cc29d3266e535dd9da1099688d9cb3ca4753813571e071763d17725460962
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/kit
RUN groupadd --gid 10001 research && \
    useradd --uid 10001 --gid 10001 --home-dir /app --no-create-home --shell /usr/sbin/nologin research
WORKDIR /app
COPY --from=dependencies /opt/venv /opt/venv
COPY packages/agent-kit/src/ownbot_agent_kit /app/kit/ownbot_agent_kit
COPY apps/agent-research/research_agent /app/research_agent
USER 10001:10001
EXPOSE 8125
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD ["/opt/venv/bin/python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8125/health', timeout=3).close()"]
CMD ["/opt/venv/bin/python", "-m", "uvicorn", "research_agent.server:app", "--factory", "--host", "0.0.0.0", "--port", "8125", "--workers", "1", "--no-access-log"]
