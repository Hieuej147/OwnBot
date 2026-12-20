import os

from pydantic import SecretStr

from .openai_compat import OpenAICompatibleChat


def model_from_environment() -> OpenAICompatibleChat:
    retries = os.environ.get("AGENT_LLM_MAX_RETRIES") or "0"
    if retries not in map(str, range(11)):
        raise RuntimeError("AGENT_LLM_MAX_RETRIES must be a whole number from 0 to 10")
    os.environ["LANGSMITH_TRACING"] = "false"
    os.environ["LANGCHAIN_TRACING_V2"] = "false"
    return OpenAICompatibleChat(
        model=os.environ["AGENT_LLM_MODEL"],
        base_url=os.environ["AGENT_LLM_BASE_URL"],
        api_key=SecretStr(os.environ["AGENT_LLM_API_KEY"]),
        use_responses_api=False,
        timeout=float(os.environ.get("AGENT_LLM_TIMEOUT_SECONDS", "60")),
        max_retries=int(retries),
    )
