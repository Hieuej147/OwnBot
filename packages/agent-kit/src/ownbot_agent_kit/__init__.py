from .core import AgentSettings, RunAgent, RunContext, WireProfile

__all__ = ["AgentSettings", "RunAgent", "RunContext", "WireProfile", "create_app"]


def __getattr__(name: str):
    if name == "create_app":
        from .http import create_app

        return create_app
    raise AttributeError(name)
