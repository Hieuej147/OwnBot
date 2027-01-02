from functools import partial

import pytest

from adapter_contract import TestAdapter as AdapterContract, call
from expense_agent.server import build_app


class TestSample(AdapterContract):
    @pytest.fixture
    def adapter(self):
        return (
            partial(build_app, require_approval=True),
            call("record_expenses", {"items": [{"description": "Soup", "amount": "5"}]}),
            [call("remove_expense", {"expense_id": "e1"}, "effect")],
        )
