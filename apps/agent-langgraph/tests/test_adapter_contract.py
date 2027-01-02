from functools import partial

import pytest

from adapter_contract import TestAdapter as AdapterContract, call
from ownbot_agent.server import build_app


class TestSample(AdapterContract):
    @pytest.fixture
    def adapter(self):
        return (
            partial(build_app, require_approval=True),
            call("count_words", {"text": "Sample text"}),
            [call("delete_note", {"title": "Sample"}, "effect")],
        )
