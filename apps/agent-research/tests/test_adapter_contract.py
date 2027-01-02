import pytest

from adapter_contract import TestAdapter as AdapterContract, call
from research_agent.server import build_app


class TestSample(AdapterContract):
    @pytest.fixture
    def adapter(self):
        return (
            build_app,
            call("list_sources", {}),
            [call("request_more_budget", {"reason": "Check another source?"}, "effect")],
        )
