from decimal import Decimal

import pytest
from pydantic import ValidationError

from expense_agent import ledger


def item(description, amount, currency="VND", category=None):
    return ledger.ExpenseItem(description=description, amount=Decimal(amount), currency=currency, category=category)


def test_add_assigns_sequential_ids_and_keeps_amounts_exact():
    entries, added = ledger.add([], [item("Phở", "45000", category="food"), item("Grab", "0.10", "USD")])
    assert [entry["id"] for entry in added] == ["e1", "e2"]
    assert entries[1] == {"id": "e2", "description": "Grab", "amount": "0.10", "currency": "USD", "category": None, "date": None}
    entries, added = ledger.add(entries, [item("Taxi", "0.20", "USD", "transport")])
    assert added[0]["id"] == "e3"


def test_summary_never_mixes_currencies_and_lists_uncategorized():
    entries, _ = ledger.add([], [
        item("Phở", "45000", category="food"), item("Cà phê", "30000", category="food"),
        item("Grab", "0.10", "USD"), item("Taxi", "0.20", "USD", "transport"),
    ])
    summary = ledger.summarize(entries)
    assert summary == {
        "count": 4,
        "currencies": {
            "USD": {"total": "0.30", "categories": {"transport": "0.20", "uncategorized": "0.10"}},
            "VND": {"total": "75000", "categories": {"food": "75000"}},
        },
        "uncategorized": ["e3"],
    }


def test_set_category_and_remove_refuse_unknown_ids():
    entries, _ = ledger.add([], [item("Grab", "50000")])
    entries = ledger.set_category(entries, "e1", "transport")
    assert entries[0]["category"] == "transport"
    with pytest.raises(ledger.LedgerError, match="e9"):
        ledger.set_category(entries, "e9", "food")
    with pytest.raises(ledger.LedgerError, match="e9"):
        ledger.remove(entries, "e9")
    remaining, removed = ledger.remove(entries, "e1")
    assert remaining == [] and removed["description"] == "Grab"


@pytest.mark.parametrize("bad", [
    {"description": "x", "amount": "0"},
    {"description": "x", "amount": "-5"},
    {"description": "x", "amount": "1.234"},
    {"description": "", "amount": "5"},
    {"description": "x", "amount": "5", "currency": "vnd"},
    {"description": "x", "amount": "5", "category": "gifts"},
    {"description": "x", "amount": "5", "extra": True},
])
def test_items_are_validated(bad):
    with pytest.raises(ValidationError):
        ledger.ExpenseItem(**bad)


def test_ledger_size_is_bounded():
    entries, _ = ledger.add([], [item("x", "1")] * ledger.MAX_ENTRIES)
    with pytest.raises(ledger.LedgerError, match="at most"):
        ledger.add(entries, [item("x", "1")])
    with pytest.raises(ledger.LedgerError):
        ledger.add([], [])
